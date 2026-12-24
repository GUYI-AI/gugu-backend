import { createFixtureGroup } from '../../support/groupFixture'
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'

/**
 * 工作区文件服务 M1(迁移 20260929063000):
 *   · gugu_files 只有 files_api(20261220250000):USAGE + 12 个函数的 EXECUTE,对 chat / identity / auth 等
 *     社区对象没有任何权限(表、列、policy、schema、函数);读写都经 files_api,写只落在四列(ystate/epoch/inline_text/size_bytes)
 *     加 updated_by;
 *   · ystate / epoch 只归文件服务:客户端 INSERT、UPDATE 都写不进;
 *   · chat.files_authorize:资格走 chat.is_acting_as,可见域同 workspace_item_for;判完 claims 原样恢复。文件服务经
 *     files_api.open_grant / recheck_grants 调它(判据只有这一份),下面的判权用例都经 open_grant 以 gugu_files 跑;
 *   · 成员移出 / 文件删除各发一条 pg_notify。
 * 每条否定断言配正对照。前三组 BEGIN…ROLLBACK;通知只在提交时投递,那一组用提交过的装置并在 afterAll 清掉。
 */
interface DatabaseClient {
  connect(): Promise<void>
  end(): Promise<void>
  query<Row = Record<string, unknown>>(sql: string, values?: unknown[]): Promise<{ rows: Row[]; rowCount: number | null }>
  on(event: 'notification', listener: (message: { channel: string; payload?: string }) => void): void
}
const { Client } = createRequire(import.meta.url)('pg') as {
  Client: new (config: { connectionString: string }) => DatabaseClient
}
interface Authorized { chat_id: string; epoch: number; content_type: string; kind: string; actor_id: string; actor_name: string | null }
/** The schemas whose objects the file service may reach only through files_api. */
const COMMUNITY = ['chat', 'chat_private', 'identity', 'identity_private', 'file_private', 'auth', 'hooks', 'storage', 'moments']
const FILES_API = ['compact_cold(uuid,integer,bytea)', 'compact_live(uuid,integer,bytea,text,bigint)', 'existing_items(uuid[])',
  'item_epoch(uuid)', 'load(uuid)', 'marked_items()', 'open_grant(uuid,text,text,text)', 'pin_state(uuid,integer,bytea,text,text,bigint)',
  'recheck_grants(uuid[],text[],text[],text[])',
  'replace_stage(uuid,text,text,text,integer,jsonb,boolean,timestamp with time zone)', 'stored_row(uuid)',
  'store(uuid,integer,bytea,text,bigint,text)']

let database: DatabaseClient
let owner: string
let stranger: string
let agent: string
let strangerAgent: string
/** 建群至少要有一个别的成员:每个群都带上这个旁观者,不影响任何断言。 */
let bystander: string

function databaseUrl(): string {
  const url = new URL(process.env.GUGU_INTEGRATION_DATABASE_URL ?? process.env.GUGU_DATABASE_URL ?? '')
  if (!['postgres:', 'postgresql:'].includes(url.protocol) || !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) {
    throw new Error('workspaceFilesM1.test requires a loopback PostgreSQL database')
  }
  return url.href
}
async function asUser(id: string) {
  await database.query('SET LOCAL role TO authenticated')
  await database.query("SELECT set_config('request.jwt.claims', $1, true)", [JSON.stringify({ sub: id, role: 'authenticated' })])
}
/** 文件服务的连接:没有 JWT,只有 gugu_files 自己的授权。 */
async function asFiles() {
  await database.query('RESET role')
  await database.query("SELECT set_config('request.jwt.claims', '', true)")
  await database.query('SET LOCAL role TO gugu_files')
}
async function asService() { await database.query('RESET role') }
async function fails(sql: string, values: unknown[] = []): Promise<string> {
  await database.query('SAVEPOINT expected_failure')
  try {
    await database.query(sql, values)
  } catch (error) {
    await database.query('ROLLBACK TO SAVEPOINT expected_failure')
    return String((error as Error).message)
  }
  await database.query('RELEASE SAVEPOINT expected_failure')
  throw new Error(`expected failure, but succeeded: ${sql}`)
}
async function human(name: string): Promise<string> {
  await asService()
  const id = randomUUID()
  await database.query(`INSERT INTO auth.users (id,aud,role,email,raw_app_meta_data,raw_user_meta_data,created_at,updated_at)
    VALUES ($1,'authenticated','authenticated',$2,'{"provider":"email","providers":["email"]}','{}',now(),now())`,
  [id, `${id}@workspace-files.invalid`])
  await database.query(`INSERT INTO identity.users (id, type, display_name) VALUES ($1,'human',$2)
    ON CONFLICT (id) DO UPDATE SET display_name = EXCLUDED.display_name`, [id, name])
  await database.query(`INSERT INTO identity.gugu_devices (device_id,user_id,label,hostname,platform)
    VALUES ($1,$2,'files fixture','fixture','darwin')`, [`dev-${id}`, id])
  return id
}
async function agentOf(ownerId: string, name: string): Promise<string> {
  await asService()
  const id = randomUUID()
  await database.query(`INSERT INTO identity.users (id, type, display_name, owner_user_id, agent_public, device_id)
    VALUES ($1,'agent',$2,$3,true,$4)`, [id, name, ownerId, `dev-${ownerId}`])
  return id
}
async function newGroup(creator: string, initial: string[]): Promise<string> {
  const id = randomUUID()
  await asUser(creator)
  await createFixtureGroup(database, [
    id, 'Files group', creator, JSON.stringify([...initial, bystander].map((user_id) => ({ user_id, role: 'member' }))),
  ])
  await asService()
  return id
}
async function join(chatId: string, userId: string) {
  await asService()
  await database.query("INSERT INTO chat.chat_members (chat_id,user_id,role) VALUES ($1,$2,'member')", [chatId, userId])
}
async function document(chatId: string, by: string, text = 'body'): Promise<string> {
  await asService()
  const { rows } = await database.query<{ id: string }>(
    `INSERT INTO chat.workspace_items (chat_id, kind, filename, inline_text, size_bytes, created_by)
     VALUES ($1,'document','notes.md',$2,octet_length($2),$3) RETURNING id`,
    [chatId, text, by],
  )
  await asService()
  return rows[0]!.id
}
/** The service's own grant read (files_api.open_grant → chat.files_authorize), as gugu_files; the rule's six columns. */
async function authorize(itemId: string, userId: string, asUserId: string | null = null): Promise<Authorized[]> {
  await asFiles()
  const { rows } = await database.query<Authorized>(
    'SELECT chat_id, epoch, content_type, kind, actor_id, actor_name FROM files_api.open_grant($1,$2,$3,NULL)', [itemId, userId, asUserId])
  await asService()
  return rows
}

beforeAll(async () => {
  database = new Client({ connectionString: databaseUrl() })
  await database.connect()
})
afterAll(async () => { await database?.end() })
beforeEach(async () => {
  await database.query('BEGIN')
  // 迁移身份建出的角色,它自己有 ADMIN 但没有 SET:测试连接要切进 gugu_files,在本事务里给自己一次(随 ROLLBACK 撤回)。
  // ⚠️ 必须写出角色名:本地 PG17 栈上 `GRANT … TO CURRENT_USER` 会让整个库进程崩溃重启(09-29 实撞)。
  await database.query("DO $$ BEGIN EXECUTE format('GRANT gugu_files TO %I', current_user); END $$")
  owner = await human('Owner')
  stranger = await human('Stranger')
  agent = await agentOf(owner, 'Owner Agent')
  strangerAgent = await agentOf(stranger, 'Stranger Agent')
  bystander = await human('Bystander')
})
afterEach(async () => {
  if (!database) return
  try {
    await asService()
    await database.query('SET CONSTRAINTS ALL IMMEDIATE')
  } finally {
    await database.query('ROLLBACK')
  }
})

describe('gugu_files:policy 放行的只读 + 四列写', () => {
  it('角色形态:迁移建出来 NOLOGIN、非超级用户、不绕 RLS,和任何 API 角色互不成员', async () => {
    const { rows } = await database.query<{ rolcanlogin: boolean; rolsuper: boolean; rolbypassrls: boolean; rolconnlimit: number }>(
      "SELECT rolcanlogin, rolsuper, rolbypassrls, rolconnlimit FROM pg_roles WHERE rolname = 'gugu_files'",
    )
    expect(rows).toEqual([{ rolcanlogin: false, rolsuper: false, rolbypassrls: false, rolconnlimit: 16 }])
    const linked = await database.query<{ edge: string }>(`
      SELECT r.rolname || ' -> ' || m.rolname AS edge
        FROM pg_auth_members am
        JOIN pg_roles r ON r.oid = am.member
        JOIN pg_roles m ON m.oid = am.roleid
       WHERE r.rolname = 'gugu_files'
          OR (m.rolname = 'gugu_files' AND r.rolname IN ('anon', 'authenticated', 'service_role', 'authenticator'))`)
    // gugu_files 不是任何角色的成员;API 角色都不是它的成员(文件服务测试的一次性登录角色、测试连接自己给自己的授权不算)。
    expect(linked.rows).toEqual([])
  })

  it('不在群里也读得到任意群的文件(经 files_api.load),而同样不在群里的 authenticated 读不到;表与成员行它直接读不到', async () => {
    const group = await newGroup(owner, [agent])
    const doc = await document(group, owner)
    await asUser(stranger)
    expect((await database.query('SELECT id FROM chat.workspace_items WHERE id = $1', [doc])).rows).toEqual([])
    expect((await database.query('SELECT user_id FROM chat.chat_members WHERE chat_id = $1', [group])).rows).toEqual([])

    await asFiles()
    expect((await database.query('SELECT chat_id, ystate, epoch FROM files_api.load($1)', [doc])).rows)
      .toEqual([{ chat_id: group, ystate: null, epoch: 0 }])
    expect((await database.query('SELECT id FROM files_api.existing_items($1)', [[doc, randomUUID()]])).rows).toEqual([{ id: doc }])
    expect(await fails('SELECT id FROM chat.workspace_items WHERE id = $1', [doc])).toMatch(/permission denied/)
    expect(await fails('SELECT user_id FROM chat.chat_members WHERE chat_id = $1', [group])).toMatch(/permission denied/)
    expect(await fails('SELECT 1 FROM chat.active_members LIMIT 1')).toMatch(/permission denied/)
    expect(await fails('SELECT 1 FROM identity.member_liveness LIMIT 1')).toMatch(/permission denied/)
  })

  it('只经 files_api 写,且只写那几列、只写进它读的那一代;直接 UPDATE / INSERT / DELETE 一律被拒,别的表读不到', async () => {
    const group = await newGroup(owner, [])
    const doc = await document(group, owner)
    await asFiles()
    expect((await database.query('SELECT files_api.store($1, 0, $2, $3, 5, $4) AS n', [doc, Buffer.from([1, 2, 3]), 'body!', owner])).rows)
      .toEqual([{ n: 1 }])
    expect((await database.query('SELECT files_api.store($1, 7, $2, $3, 5, $4) AS n', [doc, Buffer.from([1]), 'stale', owner])).rows)
      .toEqual([{ n: 0 }])
    expect((await database.query('SELECT files_api.compact_cold($1, 0, $2) AS n', [doc, Buffer.from([4, 5, 6, 7])])).rows).toEqual([{ n: 1 }])
    expect((await database.query('SELECT files_api.compact_cold($1, 0, $2) AS n', [doc, Buffer.from([9])])).rows).toEqual([{ n: 0 }])
    expect(await fails('UPDATE chat.workspace_items SET ystate = $1 WHERE id = $2', [Buffer.from([1]), doc])).toMatch(/permission denied/)
    expect(await fails('UPDATE chat.workspace_items SET filename = $1 WHERE id = $2', ['x.md', doc])).toMatch(/permission denied/)
    expect(await fails(`INSERT INTO chat.workspace_items (chat_id, kind, filename, created_by) VALUES ($1,'document','y.md',NULL)`, [group]))
      .toMatch(/permission denied/)
    expect(await fails('DELETE FROM chat.workspace_items WHERE id = $1', [doc])).toMatch(/permission denied/)
    expect(await fails('SELECT 1 FROM chat.messages LIMIT 1')).toMatch(/permission denied/)
    expect(await fails('SELECT 1 FROM identity.users LIMIT 1')).toMatch(/permission denied/)
    await asService()
    expect((await database.query('SELECT inline_text, size_bytes::int AS size, epoch, length(ystate) AS ys, updated_by FROM chat.workspace_items WHERE id = $1', [doc])).rows)
      .toEqual([{ inline_text: 'body!', size: 5, epoch: 1, ys: 4, updated_by: owner }])
  })
})

describe('gugu_files 只有 files_api(20261220250000)', () => {
  it('chat / identity / auth 等社区 schema 里任何表、视图、列都没有权限,也没有这些 schema 的 USAGE', async () => {
    const { rows } = await database.query<{ object: string }>(`
      SELECT c.oid::regclass::text || ' ' || p AS object
        FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        CROSS JOIN unnest(ARRAY['SELECT','INSERT','UPDATE','DELETE','TRUNCATE','REFERENCES','TRIGGER']) p
       WHERE n.nspname = ANY($1) AND c.relkind IN ('r','v','m','p','f')
         AND CASE WHEN c.relkind IN ('r','v','m','p','f') THEN has_table_privilege('gugu_files', c.oid, p)
                  OR (p IN ('SELECT','INSERT','UPDATE','REFERENCES') AND has_any_column_privilege('gugu_files', c.oid, p)) END
      UNION ALL
      SELECT 'schema ' || n.nspname FROM pg_namespace n WHERE n.nspname = ANY($1) AND has_schema_privilege('gugu_files', n.oid, 'USAGE')
      UNION ALL
      SELECT 'sequence ' || c.oid::regclass FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = ANY($1) AND c.relkind = 'S'
         AND CASE WHEN c.relkind = 'S' THEN has_sequence_privilege('gugu_files', c.oid, 'USAGE,SELECT,UPDATE') END`, [COMMUNITY])
    expect(rows).toEqual([])
    // The check above sees these schemas: it is not vacuous.
    expect((await database.query<{ n: number }>(`SELECT count(*)::int AS n FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname IN ('chat','identity','auth') AND c.relkind = 'r'`)).rows[0]!.n).toBeGreaterThan(50)
  })

  it('点名给它的权限只有 files_api 的 USAGE 和那 12 个函数的 EXECUTE;没有一条 policy 点它的名', async () => {
    const { rows } = await database.query<{ grant: string }>(`
      SELECT 'schema ' || n.nspname || ' ' || a.privilege_type AS grant FROM pg_namespace n, aclexplode(n.nspacl) a WHERE a.grantee = 'gugu_files'::regrole
      UNION ALL SELECT 'table ' || c.oid::regclass || ' ' || a.privilege_type FROM pg_class c, aclexplode(c.relacl) a WHERE a.grantee = 'gugu_files'::regrole
      UNION ALL SELECT 'column ' || c.oid::regclass || '.' || t.attname || ' ' || a.privilege_type
        FROM pg_attribute t JOIN pg_class c ON c.oid = t.attrelid, aclexplode(t.attacl) a WHERE a.grantee = 'gugu_files'::regrole
      UNION ALL SELECT 'function ' || p.oid::regprocedure || ' ' || a.privilege_type FROM pg_proc p, aclexplode(p.proacl) a WHERE a.grantee = 'gugu_files'::regrole
      UNION ALL SELECT 'policy ' || polrelid::regclass || '.' || polname FROM pg_policy WHERE 'gugu_files'::regrole = ANY(polroles)
      UNION ALL SELECT 'default ' || d.defaclobjtype::text FROM pg_default_acl d, aclexplode(d.defaclacl) a WHERE a.grantee = 'gugu_files'::regrole`)
    expect(rows.map((r) => r.grant).sort()).toEqual([
      ...FILES_API.map((f) => `function files_api.${f} EXECUTE`), 'schema files_api USAGE',
    ].sort())
  })

  it('files_api 的函数:postgres 所有、SECURITY DEFINER、search_path 为空;只有 gugu_files 能调(PUBLIC / anon / authenticated / service_role 都不能)', async () => {
    const { rows } = await database.query<{ fn: string; owner: string; definer: boolean; config: string[] | null; callers: string[] }>(`
      SELECT p.oid::regprocedure::text AS fn, pg_get_userbyid(p.proowner) AS owner, p.prosecdef AS definer, p.proconfig AS config,
             ARRAY(SELECT r FROM unnest(ARRAY['PUBLIC','anon','authenticated','service_role','gugu_files']) r
                    WHERE (r = 'PUBLIC' AND EXISTS (SELECT 1 FROM aclexplode(COALESCE(p.proacl, acldefault('f', p.proowner))) a WHERE a.grantee = 0))
                       OR (r <> 'PUBLIC' AND has_function_privilege(r, p.oid, 'EXECUTE'))) AS callers
        FROM pg_proc p WHERE p.pronamespace = 'files_api'::regnamespace ORDER BY 1`)
    expect(rows.sort((a, b) => (a.fn < b.fn ? -1 : 1))).toEqual(FILES_API.map((f) => `files_api.${f}`).sort().map((fn) => ({
      fn, owner: 'postgres', definer: true, config: ['search_path=""'], callers: ['gugu_files'],
    })))
    for (const role of ['anon', 'authenticated', 'service_role']) {
      expect(await (async () => {
        await database.query(`SET LOCAL ROLE ${role}`)
        try { return await fails('SELECT * FROM files_api.item_epoch($1)', [randomUUID()]) } finally { await asService() }
      })()).toMatch(/permission denied/)
    }
  })

  it('the release\'s own narrowing check passes here, and fails on a default privilege or a sequence grant naming gugu_files', async () => {
    // The check exactly as the migration runs it (DO $narrow$ … END $narrow$), not a copy.
    const migration = readFileSync(new URL('../../../supabase/migrations/20261220250000_files_api.sql', import.meta.url), 'utf8')
    const narrow = /^DO \$narrow\$[\s\S]*?^END \$narrow\$;$/m.exec(migration)?.[0]
    expect(narrow).toBeDefined()
    await database.query(narrow!)
    const firing = async (grant: string) => {
      await database.query('SAVEPOINT narrowing')
      try {
        await database.query(grant)
        return await fails(narrow!)
      } finally {
        await database.query('ROLLBACK TO SAVEPOINT narrowing')
      }
    }
    expect(await firing('ALTER DEFAULT PRIVILEGES IN SCHEMA chat GRANT SELECT ON TABLES TO gugu_files'))
      .toMatch(/gugu_files still holds: default privileges on r for \S+ in chat$/)
    expect(await firing('ALTER DEFAULT PRIVILEGES GRANT EXECUTE ON FUNCTIONS TO gugu_files'))
      .toMatch(/gugu_files still holds: default privileges on f for \S+$/)
    expect(await firing('GRANT USAGE ON SEQUENCE identity.mycel_id_seq TO gugu_files'))
      .toMatch(/gugu_files still holds: sequence identity\.mycel_id_seq$/)
    // Rolled back: the check passes again, and no default privilege names gugu_files.
    await database.query(narrow!)
    expect((await database.query(`SELECT 1 FROM pg_default_acl d, aclexplode(d.defaclacl) a WHERE a.grantee = 'gugu_files'::regrole`)).rows).toEqual([])
  })

  it('判据只有一份:open_grant 与 recheck_grants 调 chat.files_authorize(4 参),replace_stage 调 chat.files_replace_stage;files_api 里没有它们的副本', async () => {
    const defs = Object.fromEntries((await database.query<{ name: string; def: string }>(`
      SELECT p.proname AS name, pg_get_functiondef(p.oid) AS def FROM pg_proc p WHERE p.pronamespace = 'files_api'::regnamespace`)).rows
      .map((r) => [r.name, r.def]))
    expect(defs.open_grant).toContain('chat.files_authorize(p_item, p_user, p_as, p_session)')
    expect(defs.recheck_grants).toContain('chat.files_authorize(p.item_id, p.user_id, p.actor_id, p.session_id)')
    expect(defs.replace_stage).toContain('chat.files_replace_stage(p_item, p_user, p_actor, p_key, p_expected, p_prepared, p_finish, p_expected_at)')
    for (const [name, def] of Object.entries(defs)) {
      expect({ name, copies: def.match(/is_acting_as|is_chat_member|file_session|file_blob_uploads|workspace_require_writable/g) ?? [] })
        .toEqual({ name, copies: [] })
    }
    // Behaviour: the installation's file-session policy (hooks.file_session, read only by the 4-argument rule) decides
    // open_grant too. A denying policy closes it; the default one opens it.
    const group = await newGroup(owner, [])
    const doc = await document(group, owner)
    expect(await authorize(doc, owner)).toHaveLength(1)
    await database.query(`CREATE OR REPLACE FUNCTION hooks.file_session(p_actor uuid, p_session text)
      RETURNS TABLE(allowed boolean, session_required boolean) LANGUAGE sql STABLE SET search_path = pg_catalog
      AS $$ SELECT false, false $$`)
    expect(await authorize(doc, owner)).toEqual([])
    await asFiles()
    expect((await database.query('SELECT * FROM files_api.recheck_grants($1, $2, $3, $4)', [[doc], [owner], [null], [null]])).rows).toEqual([])
    await asService()
  })
})

describe('改名(20260929155000):对象逐个 rename,旧名一个不剩', () => {
  it('角色、判权入口、policy、触发器与通知函数都是新名字;角色设置跟着过来;旧名在库里查不到', async () => {
    const names = async (sql: string) => (await database.query<{ name: string }>(sql)).rows.map((row) => row.name).sort()
    expect(await names("SELECT rolname AS name FROM pg_roles WHERE rolname IN ('gugu_files', 'gugu_rooms')")).toEqual(['gugu_files'])
    expect((await database.query<{ setting: string[] }>(`
      SELECT s.setconfig AS setting FROM pg_db_role_setting s JOIN pg_roles r ON r.oid = s.setrole
       WHERE r.rolname = 'gugu_files' AND s.setdatabase = 0`)).rows[0]?.setting.sort())
      .toEqual(['idle_in_transaction_session_timeout=30s', 'statement_timeout=10s'])
    const both = (...stems: string[]) => stems.flatMap((s) => [s.replace('@', 'rooms'), s.replace('@', 'files')])
    const functions = both('@_authorize', 'notify_@_member_removed', 'notify_@_item_deleted')
    expect(await names(`
      SELECT DISTINCT p.proname AS name FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
       WHERE n.nspname = 'chat' AND p.proname = ANY('{${functions}}'::text[])`))
      .toEqual(['files_authorize', 'notify_files_item_deleted', 'notify_files_member_removed'])
    // The three gugu_files policies went with its table grants (20261220250000_files_api); neither name is left.
    const policies = both('workspace_items_@_select', 'workspace_items_@_update', 'chat_members_@_select')
    expect(await names(`SELECT policyname AS name FROM pg_policies WHERE policyname = ANY('{${policies}}'::text[])`)).toEqual([])
    const triggers = both('chat_members_notify_@_removed', 'workspace_items_notify_@_deleted')
    expect(await names(`SELECT tgname AS name FROM pg_trigger WHERE tgname = ANY('{${triggers}}'::text[])`))
      .toEqual(['chat_members_notify_files_removed', 'workspace_items_notify_files_deleted'])
    // 判权入口:gugu_files 经 files_api.open_grant 进来,chat.files_authorize 本身谁也不能直接调;anon / authenticated 两个都不能
    const can = async (role: string, fn: string) =>
      (await database.query<{ ok: boolean }>('SELECT has_function_privilege($1, $2, \'EXECUTE\') AS ok', [role, fn])).rows[0]!.ok
    for (const fn of ['chat.files_authorize(uuid, text, text)', 'chat.files_authorize(uuid, text, text, text)']) {
      expect([await can('gugu_files', fn), await can('authenticated', fn), await can('anon', fn)]).toEqual([false, false, false])
    }
    const open = 'files_api.open_grant(uuid, text, text, text)'
    expect([await can('gugu_files', open), await can('authenticated', open), await can('anon', open)]).toEqual([true, false, false])
  })
})

describe('ystate / epoch 只归文件服务', () => {
  it('成员 INSERT 带 ystate 或 epoch 被拒(20261017194408 起成员直接写表一列都不行,只经 *_as);成员 UPDATE 也改不了这两列;读照旧', async () => {
    const group = await newGroup(owner, [])
    await asUser(owner)
    expect(await fails(
      `INSERT INTO chat.workspace_items (chat_id, kind, filename, inline_text, created_by, ystate) VALUES ($1,'document','a.md','x',$2,'\\x01')`,
      [group, owner],
    )).toMatch(/permission denied/)
    await asUser(owner)
    expect(await fails(
      `INSERT INTO chat.workspace_items (chat_id, kind, filename, inline_text, created_by, epoch) VALUES ($1,'document','a.md','x',$2,7)`,
      [group, owner],
    )).toMatch(/permission denied/)
    const doc = await document(group, owner)
    // 读照旧:成员经 PostgREST(表级 SELECT + RLS)读得到 epoch —— 主进程靠它给页面发打开文件的许可;不是成员读不到。
    await asUser(owner)
    expect((await database.query('SELECT epoch FROM chat.workspace_items WHERE id = $1', [doc])).rows).toEqual([{ epoch: 0 }])
    await asUser(stranger)
    expect((await database.query('SELECT epoch FROM chat.workspace_items WHERE id = $1', [doc])).rows).toEqual([])
    await asUser(owner)
    expect(await fails('UPDATE chat.workspace_items SET filename = $1 WHERE id = $2', ['renamed.md', doc])).toMatch(/permission denied/)
    await asUser(owner)
    expect(await fails('UPDATE chat.workspace_items SET ystate = $1 WHERE id = $2', [Buffer.from([9]), doc])).toMatch(/permission denied/)
    await asUser(owner)
    expect(await fails('UPDATE chat.workspace_items SET epoch = 5 WHERE id = $1', [doc])).toMatch(/permission denied/)
  })
})

describe('chat.workspace_get_as 带 epoch(20260929192000):代 agent 打开时文档名 <id>@<epoch> 的唯一来源', () => {
  it('主人不在群里、agent 在:按 agent 读到的 epoch 和表里一致,冷压缩换代(epoch + 1)后跟着变;按主人自己读不到', async () => {
    const group = await newGroup(stranger, [])
    await join(group, agent)
    const doc = await document(group, stranger)
    const epochAs = async (actor: string) => {
      await asUser(owner)
      const { rows } = await database.query<{ id: string; epoch: number }>('SELECT id, epoch FROM chat.workspace_get_as($1,$2)', [doc, actor])
      await asService()
      return rows
    }
    expect(await epochAs(agent)).toEqual([{ id: doc, epoch: 0 }])
    await database.query('UPDATE chat.workspace_items SET epoch = epoch + 1 WHERE id = $1', [doc])
    expect(await epochAs(agent)).toEqual([{ id: doc, epoch: 1 }])
    // 对照:主人不在这个群,按自己读不到(判据不变,只是多了一列)
    await asUser(owner)
    expect(await fails('SELECT epoch FROM chat.workspace_get_as($1,$2)', [doc, owner])).toMatch(/workspace item not found/)
    await asService()
  })
})

describe('chat.files_authorize:资格走 is_acting_as,可见域同 workspace_item_for', () => {
  it('人:成员放行、带回条目元数据;不在群里与不存在同样返回空', async () => {
    const group = await newGroup(owner, [])
    const doc = await document(group, owner)
    expect(await authorize(doc, owner)).toEqual([
      { chat_id: group, epoch: 0, content_type: 'text/markdown', kind: 'document', actor_id: owner, actor_name: 'Owner' },
    ])
    expect(await authorize(doc, stranger)).toEqual([])
    expect(await authorize(randomUUID(), owner)).toEqual([])
  })

  it('agent:按 agent 自己是不是成员判 —— 主人在、agent 不在 ⇒ 空;agent 入群 ⇒ 放行;主人不在也放行', async () => {
    const group = await newGroup(owner, [])
    const doc = await document(group, owner)
    expect(await authorize(doc, owner, agent)).toEqual([])
    await join(group, agent)
    expect(await authorize(doc, owner, agent)).toMatchObject([{ chat_id: group, actor_id: agent, actor_name: 'Owner Agent' }])

    const theirs = await newGroup(stranger, [])
    await join(theirs, agent)
    const theirDoc = await document(theirs, stranger)
    expect(await authorize(theirDoc, owner)).toEqual([])
    expect(await authorize(theirDoc, owner, agent)).toMatchObject([{ chat_id: theirs, actor_id: agent }])
  })

  it('资格:别人的 agent 拒,陌生人拿主人的 agent 也拒(agent 本身在群里)', async () => {
    const group = await newGroup(owner, [agent, stranger])
    await join(group, strangerAgent)
    const doc = await document(group, owner)
    expect(await authorize(doc, owner, strangerAgent)).toEqual([])
    expect(await authorize(doc, stranger, agent)).toEqual([])
    // 正对照:各自替自己的 agent 问都能过。
    expect(await authorize(doc, owner, agent)).toMatchObject([{ actor_id: agent }])
    expect(await authorize(doc, stranger, strangerAgent)).toMatchObject([{ actor_id: strangerAgent }])
  })

  // 20261005114650(主人 10-05「私聊也是得有面板的」):私聊也有自己的工作区,判据和群一样只看是不是成员。
  it('私聊也是工作区:两个成员都能过;不在这个私聊里的(主人的 agent)返回空', async () => {
    const dm = randomUUID()
    await asService()
    await database.query(`INSERT INTO chat.chats (id, kind, name, creator_user_id) VALUES ($1,'dm',NULL,$2)`, [dm, owner])
    await database.query(`INSERT INTO chat.chat_members (chat_id,user_id,role) VALUES ($1,$2,'member'),($1,$3,'member')`, [dm, owner, stranger])
    const dmDoc = await document(dm, owner)
    expect(await authorize(dmDoc, owner)).toMatchObject([{ chat_id: dm, actor_id: owner }])
    expect(await authorize(dmDoc, stranger)).toMatchObject([{ chat_id: dm, actor_id: stranger }])
    expect(await authorize(dmDoc, owner, agent)).toEqual([])
  })

  it('判完把 claims 原样放回:之前没有就还是没有,之前是谁就还是谁', async () => {
    const group = await newGroup(owner, [agent])
    const doc = await document(group, owner)
    // 按 auth.uid() 的读法看(两处 GUC,空串当没有);gugu_files 没有 auth schema 的 USAGE,直接读 GUC。
    const effective = `SELECT COALESCE(NULLIF(current_setting('request.jwt.claim.sub', true), ''),
                                       NULLIF(current_setting('request.jwt.claims', true), '')::jsonb ->> 'sub') AS uid`
    await asFiles()
    expect((await database.query('SELECT * FROM files_api.open_grant($1,$2,$3,NULL)', [doc, owner, agent])).rows).toHaveLength(1)
    expect((await database.query(effective)).rows).toEqual([{ uid: null }])
    await database.query("SELECT set_config('request.jwt.claims', $1, true)", [JSON.stringify({ sub: stranger, role: 'authenticated' })])
    expect((await database.query('SELECT * FROM files_api.open_grant($1,$2,$3,NULL)', [doc, owner, agent])).rows).toHaveLength(1)
    expect((await database.query(effective)).rows).toEqual([{ uid: stranger }])
  })

  it('只有一扇门:authenticated 调不了 files_authorize,gugu_files 也直接调不了 is_acting_as 和 files_authorize', async () => {
    const group = await newGroup(owner, [])
    const doc = await document(group, owner)
    await asUser(owner)
    expect(await fails('SELECT * FROM chat.files_authorize($1,$2,NULL)', [doc, owner])).toMatch(/permission denied/)
    await asFiles()
    // is_acting_as 在 auth.uid() 为空时放行(「服务端自己」):文件服务的连接上正是空的,所以绝不能让它直接调。
    expect(await fails('SELECT chat.is_acting_as($1)', [agent])).toMatch(/permission denied/)
    expect(await fails('SELECT * FROM chat.files_authorize($1,$2,NULL,NULL)', [doc, owner])).toMatch(/permission denied/)
    await database.query('SET LOCAL role TO anon')
    expect(await fails('SELECT * FROM chat.files_authorize($1,$2,NULL)', [doc, owner])).toMatch(/permission denied/)
  })
})

describe('文件服务的两条通知(提交时投递)', () => {
  let actor: DatabaseClient
  let listener: DatabaseClient
  const created: { users: string[]; chats: string[] } = { users: [], chats: [] }
  const heard: { channel: string; payload?: string }[] = []
  /** 通道是全库共用的:同时在跑的别的测试(文件服务的)也在删成员、删文件,只看自己这个群 / 这个文件的。 */
  const about = (prefix: string) => heard.filter((h) => h.payload === prefix || h.payload?.startsWith(`${prefix}:`))

  // 提交过的装置只建 identity.users,❌ auth.users:注册触发器会往全局的计费 / 网关队列里写行,
  // 同时在跑的 gatewayPoolSyncRequests5961 从那条队列里按「最早一条」认领,会认到这里的人。
  async function committedHuman(name: string): Promise<string> {
    const id = randomUUID()
    await actor.query(`INSERT INTO identity.users (id, type, display_name) VALUES ($1,'human',$2)`, [id, name])
    created.users.push(id)
    return id
  }
  async function committedGroup(creator: string, members: string[]): Promise<string> {
    const id = randomUUID()
    await actor.query('BEGIN')
    await actor.query(`INSERT INTO chat.chats (id, kind, name, creator_user_id) VALUES ($1,'group','Files notify',$2)`, [id, creator])
    await actor.query(`INSERT INTO chat.chat_members (chat_id,user_id,role) SELECT $1, u, CASE WHEN u = $2 THEN 'owner' ELSE 'member' END
      FROM unnest($3::text[]) AS u`, [id, creator, [creator, ...members]])
    await actor.query('COMMIT')
    created.chats.push(id)
    return id
  }
  async function settle() {
    // 通知随提交投递;监听端再绕一个往返,保证已经收进来。
    await listener.query('SELECT 1')
    await new Promise((resolve) => setTimeout(resolve, 50))
    await listener.query('SELECT 1')
  }

  beforeAll(async () => {
    actor = new Client({ connectionString: databaseUrl() })
    listener = new Client({ connectionString: databaseUrl() })
    await actor.connect()
    await listener.connect()
    listener.on('notification', (message) => { heard.push({ channel: message.channel, payload: message.payload }) })
    await listener.query('LISTEN files_member_removed')
    await listener.query('LISTEN files_item_deleted')
  })
  afterAll(async () => {
    try {
      if (created.chats.length) await actor.query('DELETE FROM chat.chats WHERE id = ANY($1)', [created.chats])
      if (created.users.length) await actor.query('DELETE FROM identity.users WHERE id = ANY($1)', [created.users])
    } finally {
      await actor?.end()
      await listener?.end()
    }
  })

  it('移出成员 ⇒ files_member_removed <chat>:<user>;改成员行、回滚的删除都不发', async () => {
    const boss = await committedHuman('Notify Owner')
    const member = await committedHuman('Notify Member')
    // 群至少要留两个人,删掉一个之后还得合法。
    const group = await committedGroup(boss, [member, await committedHuman('Notify Stayer')])
    await settle()
    heard.length = 0

    await actor.query('UPDATE chat.chat_members SET updated_at = now() WHERE chat_id = $1 AND user_id = $2', [group, member])
    await actor.query('BEGIN')
    await actor.query('DELETE FROM chat.chat_members WHERE chat_id = $1 AND user_id = $2', [group, member])
    await actor.query('ROLLBACK')
    await settle()
    expect(about(group)).toEqual([])

    await actor.query('DELETE FROM chat.chat_members WHERE chat_id = $1 AND user_id = $2', [group, member])
    await settle()
    expect(about(group)).toEqual([{ channel: 'files_member_removed', payload: `${group}:${member}` }])
  })

  it('删文件 ⇒ files_item_deleted <id>;改文件不发', async () => {
    const boss = await committedHuman('Notify Item Owner')
    const group = await committedGroup(boss, [await committedHuman('Notify Item Member')])
    const { rows } = await actor.query<{ id: string }>(
      `INSERT INTO chat.workspace_items (chat_id, kind, filename, inline_text, created_by) VALUES ($1,'document','n.md','x',$2) RETURNING id`,
      [group, boss],
    )
    const doc = rows[0]!.id
    await settle()
    heard.length = 0

    await actor.query('UPDATE chat.workspace_items SET inline_text = $1 WHERE id = $2', ['y', doc])
    await settle()
    expect(about(doc)).toEqual([])

    await actor.query('DELETE FROM chat.workspace_items WHERE id = $1', [doc])
    await settle()
    expect(about(doc)).toEqual([{ channel: 'files_item_deleted', payload: doc }])
  })
})
