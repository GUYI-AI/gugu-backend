// #420 group incoming webhooks against the real database.
//   · lifecycle: create → post → rotate (old URL 404) → disable (403) → enable → rename → delete, with the notices;
//   · only owners/admins manage, as themselves or as an admin agent they own; the table, chat.webhook_post and the
//     private helpers are closed to API roles;
//   · 20 posts a minute per webhook, 60 per group; one message per idempotency key (remembered per webhook, ids random); nobody can forge a webhook row;
//   · targets: set on the webhook (current members, at most 20), copied to each post; all of them gone → refused;
//   · wake: like a person's message — targets are woken, an untargeted post reaches active listeners only;
//   · readers: messages_view, sync_since, history, the agent inbox (a woken agent gets the row it was woken for);
// Loopback PostgreSQL from `GUGU_INTEGRATION_DATABASE_URL`; database cases run in BEGIN…ROLLBACK.
import { randomUUID } from 'node:crypto'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { BEGIN_READING_REVISIONS } from '../../support/revisionTransaction'

const url = process.env.GUGU_INTEGRATION_DATABASE_URL ?? ''
let db: pg.Client
beforeAll(async () => {
  const target = new URL(url)
  if (!['postgres:', 'postgresql:'].includes(target.protocol) || !['localhost', '127.0.0.1', '[::1]'].includes(target.hostname)) {
    throw new Error('Group webhook contracts require an installed disposable loopback backend')
  }
  db = new pg.Client({ connectionString: url }); await db.connect()
  await db.query("SET statement_timeout='20s'")
})
afterAll(async () => { await db?.end() })

type Failure = { code: string; message: string }
type Outcome<Row> = { rows?: Row[]; error?: Failure }
type Role = 'authenticated' | 'anon' | 'service_role'

/** As a role (with the user's claims) inside the running transaction; a failure is returned, not thrown. */
async function as<Row = Record<string, unknown>>(role: Role, user: string | null, sql: string, values: unknown[] = []): Promise<Outcome<Row>> {
  await db.query('SAVEPOINT as_role')
  try {
    await db.query("SELECT set_config('request.jwt.claims',$1,true), set_config('role',$2,true)",
      [JSON.stringify(user ? { sub: user, role } : { role }), role])
    const { rows } = await db.query(sql, values)
    await db.query('RELEASE SAVEPOINT as_role')
    await db.query("SELECT set_config('role','postgres',true), set_config('request.jwt.claims','',true)")
    return { rows: rows as Row[] }
  } catch (error) {
    await db.query('ROLLBACK TO SAVEPOINT as_role')
    await db.query("SELECT set_config('role','postgres',true), set_config('request.jwt.claims','',true)")
    const failure = error as { code?: string; message?: string }
    return { error: { code: String(failure.code), message: String(failure.message) } }
  }
}
const user = <Row = Record<string, unknown>>(id: string, sql: string, values: unknown[] = []) => as<Row>('authenticated', id, sql, values)

async function inRollback(body: () => Promise<void>) {
  await db.query(BEGIN_READING_REVISIONS)
  try { await body() } finally { await db.query('ROLLBACK') }
}

interface Room { owner: string; admin: string; member: string; outsider: string; agent: string; passive: string;
  adminAgent: string; group: string; device: string }
async function seedRoom(): Promise<Room> {
  const room: Room = { owner: randomUUID(), admin: randomUUID(), member: randomUUID(), outsider: randomUUID(),
    agent: randomUUID(), passive: randomUUID(), adminAgent: randomUUID(), group: randomUUID(), device: `dev-webhook-${randomUUID()}` }
  for (const [id, name] of [[room.owner, '群主'], [room.admin, '管理员'], [room.member, '成员'], [room.outsider, '路人']]) {
    await db.query("INSERT INTO identity.users(id,type,display_name) VALUES($1,'human',$2)", [id, name])
  }
  await db.query("INSERT INTO identity.gugu_devices(device_id,user_id,label,hostname,platform) VALUES($1,$2,'webhook','webhook','linux')", [room.device, room.owner])
  for (const [id, name] of [[room.agent, 'Claude 9'], [room.passive, 'Codex 3'], [room.adminAgent, '管家']]) {
    await db.query("INSERT INTO identity.users(id,type,display_name,owner_user_id,device_id,desired_status) VALUES($1,'agent',$2,$3,$4,'online')",
      [id, name, room.owner, room.device])
  }
  await db.query("INSERT INTO chat.chats(id,kind,name,creator_user_id) VALUES($1,'group','告警群',$2)", [room.group, room.owner])
  await db.query("UPDATE chat.chats SET created_at=now()-interval '1 hour' WHERE id=$1", [room.group])
  await db.query("INSERT INTO chat.chat_members(chat_id,user_id,role) VALUES($1,$2,'owner'),($1,$3,'admin'),($1,$4,'member')",
    [room.group, room.owner, room.admin, room.member])
  await db.query(`INSERT INTO chat.chat_members(chat_id,user_id,role,listen_mode,notification_level)
    VALUES($1,$2,'member','active','all'),($1,$3,'member','passive','all'),($1,$4,'admin','passive','all')`,
    [room.group, room.agent, room.passive, room.adminAgent])
  return room
}

type Hook = { id: string; chat_id: string; name: string; token: string; target_user_ids: string[]; created_by: string;
  created_by_name: string; created_at: string; disabled_at: string | null; last_used_at: string | null }
/** Signed in as `by`, acting as `actor` (itself, or an agent `by` owns). */
async function create(room: Room, name = '部署告警', targets: string[] = [], by = room.owner, actor = by): Promise<Hook> {
  const created = await user<Hook>(by, 'SELECT * FROM chat.group_webhook_create($1,$2,$3,$4)', [room.group, name, targets, actor])
  expect(created.error).toBeUndefined()
  return created.rows![0]
}
type Posted = { ok: boolean; message_id?: string; error?: string; retry_after?: number }
async function post(token: string, content = 'deploy ok', key: string | null = null): Promise<Posted> {
  const result = await as<{ result: Posted }>('service_role', null, 'SELECT chat.webhook_post($1,$2,$3) AS result', [token, key, content])
  expect(result.error).toBeUndefined()
  return result.rows![0].result
}
async function notices(room: Room) {
  return (await db.query(`SELECT content, sender_user_id, client_message_id FROM chat.messages
    WHERE chat_id=$1 AND content_type='system' AND client_message_id LIKE 'webhook-changed:%' ORDER BY seq`, [room.group])).rows
}
const woken = async (messageId: string) => (await db.query(
  'SELECT agent_user_id FROM chat.message_agent_wakes WHERE message_id=$1 ORDER BY agent_user_id', [messageId])).rows.map((row) => row.agent_user_id)
const delivered = async (messageId: string) => (await db.query(
  "SELECT payload->>'agent_user_id' AS agent FROM identity.gugu_device_commands WHERE type='agent.deliver' AND payload->>'message_id'=$1 ORDER BY 1",
  [messageId])).rows.map((row) => row.agent)

describe('group webhooks: lifecycle (#420)', () => {
  it('create → post → rotate → disable → enable → rename → delete; notices and the name stay with the messages', async () => {
    await inRollback(async () => {
      const room = await seedRoom()
      const hook = await create(room, ' 部署告警 ')
      expect(hook).toMatchObject({ chat_id: room.group, name: '部署告警', target_user_ids: [], created_by: room.owner,
        created_by_name: '群主', disabled_at: null, last_used_at: null })
      expect(hook.token).toMatch(/^ggwh_[A-Za-z0-9]{40}$/)

      const first = await post(hook.token)
      expect(first).toMatchObject({ ok: true })
      const view = await user(room.member, `SELECT sender_user_id, sender_name, content, content_type, via_webhook, via_webhook_name
        FROM chat.messages_view WHERE id=$1`, [first.message_id])
      expect(view.rows).toEqual([{ sender_user_id: null, sender_name: '部署告警', content: 'deploy ok', content_type: 'text',
        via_webhook: hook.id, via_webhook_name: '部署告警' }])
      const listed = await user<Hook>(room.admin, 'SELECT * FROM chat.group_webhooks_list($1,$2)', [room.group, room.admin])
      expect(listed.rows!.map((row) => [row.id, row.token, row.last_used_at !== null])).toEqual([[hook.id, hook.token, true]])

      const rotated = (await user<Hook>(room.admin, 'SELECT * FROM chat.group_webhook_rotate($1,$2)', [hook.id, room.admin])).rows![0]
      expect(rotated.token).toMatch(/^ggwh_[A-Za-z0-9]{40}$/)
      expect(rotated.token).not.toBe(hook.token)
      expect(await post(hook.token)).toEqual({ ok: false, error: 'not_found' })
      expect(await post(rotated.token)).toMatchObject({ ok: true })

      const disabled = (await user<Hook>(room.owner, 'SELECT * FROM chat.group_webhook_set_disabled($1,true,$2)', [hook.id, room.owner])).rows![0]
      expect(disabled.disabled_at).not.toBeNull()
      expect(await post(rotated.token)).toEqual({ ok: false, error: 'disabled' })
      expect((await user(room.owner, 'SELECT * FROM chat.group_webhook_set_disabled($1,true,$2)', [hook.id, room.owner])).error).toBeUndefined()
      expect((await user<Hook>(room.owner, 'SELECT * FROM chat.group_webhook_set_disabled($1,false,$2)', [hook.id, room.owner])).rows![0].disabled_at).toBeNull()
      expect(await post(rotated.token)).toMatchObject({ ok: true })

      // The current name is shown on earlier messages too.
      const renamed = await user<Hook>(room.admin, 'SELECT * FROM chat.group_webhook_update($1,$2,NULL,$3)', [hook.id, '发布告警', room.admin])
      expect(renamed.rows![0]).toMatchObject({ name: '发布告警', target_user_ids: [] })
      const deleted = await user<Hook>(room.owner, 'SELECT * FROM chat.group_webhook_delete($1,$2)', [hook.id, room.owner])
      expect(deleted.rows![0].id).toBe(hook.id)
      expect(await post(rotated.token)).toEqual({ ok: false, error: 'not_found' })
      expect((await user(room.owner, 'SELECT * FROM chat.group_webhooks_list($1,$2)', [room.group, room.owner])).rows).toEqual([])
      expect((await user(room.owner, 'SELECT * FROM chat.group_webhook_rotate($1,$2)', [hook.id, room.owner])).error?.message).toBe('group_webhook_not_found')
      expect((await user(room.member, 'SELECT sender_name, via_webhook_name FROM chat.messages_view WHERE id=$1', [first.message_id])).rows)
        .toEqual([{ sender_name: '发布告警', via_webhook_name: '发布告警' }])

      const shown = await notices(room)
      expect(shown.map((row) => row.content)).toEqual([
        '群主 添加了 Webhook「部署告警」', '群主 停用了 Webhook「部署告警」', '群主 重新启用了 Webhook「部署告警」', '群主 删除了 Webhook「发布告警」'])
      for (const row of shown) {
        expect(row.sender_user_id).toBeNull()
        expect(row.client_message_id).toMatch(new RegExp(`^webhook-changed:[0-9a-f-]{36}:${room.owner}$`))
      }
    })
  })

  it('a group holds at most 10 live webhooks; names are 1–32 characters on one line', async () => {
    await inRollback(async () => {
      const room = await seedRoom()
      const hooks: Hook[] = [await create(room, '告'.repeat(32))]
      expect(hooks[0].name).toHaveLength(32)
      for (let n = 2; n <= 10; n += 1) hooks.push(await create(room, `hook ${n}`))
      const eleventh = await user(room.owner, "SELECT * FROM chat.group_webhook_create($1,$2,'{}',$3)", [room.group, 'hook 11', room.owner])
      expect(eleventh.error).toMatchObject({ code: 'P0001', message: 'group_webhook_limit' })
      await user(room.owner, 'SELECT * FROM chat.group_webhook_delete($1,$2)', [hooks[0].id, room.owner])
      expect((await user(room.owner, "SELECT * FROM chat.group_webhook_create($1,$2,'{}',$3)", [room.group, 'hook 11', room.owner])).error).toBeUndefined()
      for (const name of ['', '   ', 'x'.repeat(33), 'a\nb', null]) {
        expect((await user(room.owner, "SELECT * FROM chat.group_webhook_create($1,$2,'{}',$3)", [room.group, name, room.owner])).error?.code).toBe('22023')
      }
    })
  })
})

describe('group webhooks: who may do what (#420)', () => {
  const calls = (room: Room, hook: Hook, actor: string): Array<[string, unknown[]]> => [
    ['SELECT * FROM chat.group_webhooks_list($1,$2)', [room.group, actor]],
    ["SELECT * FROM chat.group_webhook_create($1,$2,'{}',$3)", [room.group, 'mine', actor]],
    ['SELECT * FROM chat.group_webhook_update($1,$2,NULL,$3)', [hook.id, 'x', actor]],
    ['SELECT * FROM chat.group_webhook_set_disabled($1,true,$2)', [hook.id, actor]],
    ['SELECT * FROM chat.group_webhook_rotate($1,$2)', [hook.id, actor]],
    ['SELECT * FROM chat.group_webhook_delete($1,$2)', [hook.id, actor]],
  ]

  it('only owners and admins manage; members, outsiders, non-admin agents and anon are refused', async () => {
    await inRollback(async () => {
      const room = await seedRoom()
      const hook = await create(room, 'ops', [], room.admin)
      // A member or outsider as itself, and the owner acting as its agent that is not an admin.
      for (const [caller, actor] of [[room.member, room.member], [room.outsider, room.outsider], [room.owner, room.agent]]) {
        for (const [sql, values] of calls(room, hook, actor)) {
          expect((await user(caller, sql, values)).error, `${sql} as ${actor}`).toMatchObject({ code: '42501', message: 'group_manager_required' })
        }
      }
      // Acting as somebody else: another person, or an agent the caller does not own.
      for (const [caller, actor] of [[room.member, room.owner], [room.admin, room.adminAgent]]) {
        for (const [sql, values] of calls(room, hook, actor)) {
          expect((await user(caller, sql, values)).error, `${sql} as ${actor}`).toMatchObject({ code: '42501', message: 'group_actor_not_authorized' })
        }
      }
      expect((await as('anon', null, 'SELECT * FROM chat.group_webhooks_list($1,$2)', [room.group, room.owner])).error?.code).toBe('42501')
      expect(await notices(room)).toHaveLength(1)
    })
  })

  it('an admin agent manages webhooks like a person, and the notices name it', async () => {
    await inRollback(async () => {
      const room = await seedRoom()
      const hook = await create(room, '值班', [room.member], room.owner, room.adminAgent)
      expect(hook).toMatchObject({ created_by: room.adminAgent, created_by_name: '管家', target_user_ids: [room.member] })
      const listed = await user<Hook>(room.owner, 'SELECT * FROM chat.group_webhooks_list($1,$2)', [room.group, room.adminAgent])
      expect(listed.rows!.map((row) => [row.id, row.token])).toEqual([[hook.id, hook.token]])
      const changed = await user<Hook>(room.owner, 'SELECT * FROM chat.group_webhook_update($1,$2,$3,$4)', [hook.id, '值班告警', [room.agent], room.adminAgent])
      expect(changed.rows![0]).toMatchObject({ name: '值班告警', target_user_ids: [room.agent] })
      const rotated = (await user<Hook>(room.owner, 'SELECT * FROM chat.group_webhook_rotate($1,$2)', [hook.id, room.adminAgent])).rows![0]
      expect(rotated.token).not.toBe(hook.token)
      await user(room.owner, 'SELECT * FROM chat.group_webhook_set_disabled($1,true,$2)', [hook.id, room.adminAgent])
      await user(room.owner, 'SELECT * FROM chat.group_webhook_delete($1,$2)', [hook.id, room.adminAgent])
      const shown = await notices(room)
      expect(shown.map((row) => row.content)).toEqual(['管家 添加了 Webhook「值班」', '管家 停用了 Webhook「值班告警」', '管家 删除了 Webhook「值班告警」'])
      for (const row of shown) expect(row.client_message_id).toMatch(new RegExp(`^webhook-changed:[0-9a-f-]{36}:${room.adminAgent}$`))
    })
  })

  it('the table, the post function and the private helpers are closed to API roles', async () => {
    await inRollback(async () => {
      const room = await seedRoom()
      const hook = await create(room)
      for (const role of ['authenticated', 'anon', 'service_role'] as Role[]) {
        const who = role === 'authenticated' ? room.owner : null
        expect((await as(role, who, 'SELECT token FROM chat.group_webhooks')).error?.code, role).toBe('42501')
        expect((await as(role, who, 'SELECT * FROM chat_private.group_webhook_rows($1,NULL)', [room.group])).error?.code, role).toBe('42501')
        expect((await as(role, who, 'SELECT chat_private.new_group_webhook_token()')).error?.code, role).toBe('42501')
      }
      for (const role of ['authenticated', 'anon'] as Role[]) {
        expect((await as(role, role === 'anon' ? null : room.owner, 'SELECT chat.webhook_post($1,NULL,$2)', [hook.token, 'x'])).error?.code).toBe('42501')
      }
      const grants = await db.query(`SELECT p.oid::regprocedure::text AS fn, array_agg(a.grantee::regrole::text ORDER BY a.grantee::regrole::text) AS roles
        FROM pg_proc p CROSS JOIN LATERAL aclexplode(p.proacl) a
        WHERE p.oid::regprocedure::text ~ '^chat\\.(group_webhook|webhook_post)' AND a.privilege_type='EXECUTE' AND a.grantee::regrole::text <> 'postgres'
        GROUP BY 1 ORDER BY 1`)
      expect(grants.rows).toEqual([
        { fn: 'chat.group_webhook_create(text,text,text[],text)', roles: ['authenticated'] },
        { fn: 'chat.group_webhook_delete(uuid,text)', roles: ['authenticated'] },
        { fn: 'chat.group_webhook_rotate(uuid,text)', roles: ['authenticated'] },
        { fn: 'chat.group_webhook_set_disabled(uuid,boolean,text)', roles: ['authenticated'] },
        { fn: 'chat.group_webhook_update(uuid,text,text[],text)', roles: ['authenticated'] },
        { fn: 'chat.group_webhooks_list(text,text)', roles: ['authenticated'] },
        { fn: 'chat.webhook_post(text,text,text)', roles: ['service_role'] },
      ])
    })
  })

  it('binds a DM webhook to its owner and agent through rotation, disabling and room removal', async () => {
    await inRollback(async () => {
      const room = await seedRoom()
      const opened = await user<{ id: string }>(room.owner, 'SELECT chat.open_dm($1) AS id', [room.agent])
      const dm = opened.rows![0].id
      const hook = await create({ ...room, group: dm })
      expect(hook.target_user_ids).toEqual([room.agent])
      const edits: [string, unknown[]][] = [
        ['group_webhooks_list($1,$2)', [dm]],
        ["group_webhook_create($1,'other','{}',$2)", [dm]],
        ["group_webhook_update($1,'other',NULL,$2)", [hook.id]],
        ['group_webhook_set_disabled($1,true,$2)', [hook.id]],
        ['group_webhook_rotate($1,$2)', [hook.id]],
        ['group_webhook_delete($1,$2)', [hook.id]],
      ]
      for (const [rpc, args] of edits) {
        for (const [caller, actor] of [[room.outsider, room.outsider], [room.outsider, room.owner], [room.owner, room.adminAgent]]) {
          expect((await user(caller, 'SELECT * FROM chat.' + rpc, [...args, actor])).error?.code).toBe('42501')
        }
      }
      expect((await user(room.owner, 'SELECT * FROM chat.group_webhook_update($1,NULL,$2,$3)',
        [hook.id, [room.outsider], room.owner])).error?.code).toBe('22023')
      const first = await post(hook.token, 'build passed', 'run-1')
      expect(first.ok).toBe(true)
      expect(await post(hook.token, 'build passed', 'run-1')).toEqual(first)
      const message = await user(room.owner, 'SELECT chat_id, sender_user_id, via_webhook_name FROM chat.messages_view WHERE id=$1', [first.message_id])
      expect(message.rows).toEqual([{ chat_id: dm, sender_user_id: null, via_webhook_name: hook.name }])
      expect(await woken(first.message_id!)).toEqual([room.agent])
      expect(await delivered(first.message_id!)).toEqual([room.agent])

      const rotated = (await user<Hook>(room.owner, 'SELECT * FROM chat.group_webhook_rotate($1,$2)', [hook.id, room.owner])).rows![0]
      expect(await post(hook.token)).toEqual({ ok: false, error: 'not_found' })
      expect((await user(room.owner, 'SELECT * FROM chat.group_webhook_set_disabled($1,true,$2)', [hook.id, room.owner])).error).toBeUndefined()
      expect(await post(rotated.token)).toEqual({ ok: false, error: 'disabled' })
      expect((await user(room.owner, 'SELECT * FROM chat.group_webhook_set_disabled($1,false,$2)', [hook.id, room.owner])).error).toBeUndefined()
      expect((await post(rotated.token, 'new build', 'run-2')).ok).toBe(true)
      await db.query('DELETE FROM chat.chat_members WHERE chat_id=$1 AND user_id=$2', [dm, room.agent])
      expect(await post(rotated.token, 'new build', 'run-2')).toEqual({ ok: false, error: 'group_unavailable' })
      await db.query('DELETE FROM chat.chats WHERE id=$1', [dm])
      expect(await post(rotated.token, 'new build', 'run-2')).toEqual({ ok: false, error: 'not_found' })
      expect(await post(hook.token)).toEqual({ ok: false, error: 'not_found' })
    })
  })

  it('a DM without an owned agent cannot have a webhook and an archived group is unavailable', async () => {
    await inRollback(async () => {
      const room = await seedRoom()
      const hook = await create(room)
      const dm = randomUUID()
      await db.query("INSERT INTO chat.chats(id,kind,name,creator_user_id) VALUES($1,'dm','dm',$2)", [dm, room.owner])
      await db.query("INSERT INTO chat.chat_members(chat_id,user_id,role) VALUES($1,$2,'owner')", [dm, room.owner])
      expect((await user(room.owner, "SELECT * FROM chat.group_webhook_create($1,$2,'{}',$3)", [dm, 'x', room.owner])).error?.code).toBe('42501')
      await db.query("UPDATE chat.chats SET status='archived' WHERE id=$1", [room.group])
      expect(await post(hook.token)).toEqual({ ok: false, error: 'group_unavailable' })
      expect((await user(room.owner, 'SELECT * FROM chat.group_webhooks_list($1,$2)', [room.group, room.owner])).error?.code).toBe('42501')
    })
  })

  it('nobody can forge a webhook row; a deleted group takes its webhooks and their messages with it', async () => {
    await inRollback(async () => {
      const room = await seedRoom()
      const hook = await create(room)
      const posted = await post(hook.token)
      expect((await user(room.member, "INSERT INTO chat.messages(id,chat_id,sender_user_id,content,via_webhook) VALUES($1,$2,$3,'x',$4)",
        [randomUUID(), room.group, room.member, hook.id])).error?.code).toBe('23514')
      expect((await user(room.member, "INSERT INTO chat.messages(id,chat_id,sender_user_id,content,via_webhook) VALUES($1,$2,NULL,'x',$3)",
        [randomUUID(), room.group, hook.id])).error?.code).toBe('42501')
      await db.query('DELETE FROM chat.chats WHERE id=$1', [room.group])
      expect((await db.query('SELECT count(*)::int AS n FROM chat.group_webhooks WHERE chat_id=$1', [room.group])).rows[0].n).toBe(0)
      expect((await db.query('SELECT count(*)::int AS n FROM chat.messages WHERE id=$1', [posted.message_id])).rows[0].n).toBe(0)
    })
  })
})

describe('group webhooks: posting rules (#420)', () => {
  it('20 posts a minute per webhook and 60 per group, with a retry time', async () => {
    await inRollback(async () => {
      const room = await seedRoom()
      const hooks = [await create(room, 'a'), await create(room, 'b'), await create(room, 'c'), await create(room, 'd')]
      for (let n = 1; n <= 20; n += 1) expect(await post(hooks[0].token, `a${n}`), `a${n}`).toMatchObject({ ok: true })
      const limited = await post(hooks[0].token, 'a21')
      expect(limited).toMatchObject({ ok: false, error: 'rate_limited' })
      expect(limited.retry_after).toBeGreaterThanOrEqual(1)
      expect(limited.retry_after).toBeLessThanOrEqual(60)
      for (const hook of hooks.slice(1, 3)) {
        for (let n = 1; n <= 20; n += 1) expect(await post(hook.token, `${hook.name}${n}`)).toMatchObject({ ok: true })
      }
      expect(await post(hooks[3].token, 'd1')).toMatchObject({ ok: false, error: 'rate_limited' })
      expect((await db.query('SELECT count(*)::int AS n FROM chat.messages WHERE chat_id=$1 AND via_webhook IS NOT NULL', [room.group])).rows[0].n).toBe(60)
    })
  })

  it('one message per idempotency key; contents are checked in the database too', async () => {
    await inRollback(async () => {
      const room = await seedRoom()
      const hook = await create(room)
      const other = await create(room, 'other')
      const first = await post(hook.token, 'build 7 failed', 'build-7')
      expect(first.message_id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/)
      expect(await post(hook.token, 'build 7 failed', 'build-7')).toEqual(first)
      expect(await post(hook.token, 'build 7 passed', 'build-7')).toEqual({ ok: false, error: 'idempotency_conflict' })
      const elsewhere = await post(other.token, 'build 7 failed', 'build-7')
      expect(elsewhere.ok).toBe(true)
      expect(elsewhere.message_id).not.toBe(first.message_id)
      expect((await post(hook.token, 'same')).message_id).not.toBe((await post(hook.token, 'same')).message_id)
      expect((await db.query('SELECT count(*)::int AS n FROM chat.messages WHERE id=$1', [first.message_id])).rows[0].n).toBe(1)

      expect(await post(hook.token, ' \n ')).toEqual({ ok: false, error: 'invalid_payload' })
      expect(await post(hook.token, 'x'.repeat(4001))).toEqual({ ok: false, error: 'too_large' })
      expect((await post(hook.token, 'x'.repeat(4000))).ok).toBe(true)
      expect(await post(hook.token, 'x', 'k'.repeat(129))).toEqual({ ok: false, error: 'invalid_payload' })
      expect(await post('ggwh_nope', 'x')).toEqual({ ok: false, error: 'not_found' })
      expect(await post('ggwh_' + 'A'.repeat(40), 'x')).toEqual({ ok: false, error: 'not_found' })
    })
  })

  it('a member cannot take a webhook message id ahead of it: keys live per webhook, ids are random (review on #425)', async () => {
    await inRollback(async () => {
      const room = await seedRoom()
      const hook = await create(room)
      // 3ea493f derived the id from the webhook id and the key, both of which a member can see, and
      // send_message_idempotent lets a member choose a message id: the real alert then met idempotency_conflict.
      const predicted = (await db.query("SELECT md5('gugu-group-webhook:' || $1 || ':build-8')::uuid::text AS id", [hook.id])).rows[0].id
      const squat = await user(room.member,
        "SELECT id FROM chat.send_message_idempotent($1,$2,$3,NULL,'squat','text',NULL,NULL,false,false,NULL,NULL,NULL,NULL)",
        [predicted, room.group, room.member])
      expect(squat.error).toBeUndefined()
      const real = await post(hook.token, 'build 8 failed', 'build-8')
      expect(real).toMatchObject({ ok: true })
      expect(real.message_id).not.toBe(predicted)
      expect((await db.query('SELECT content, via_webhook FROM chat.messages WHERE id=$1', [real.message_id])).rows)
        .toEqual([{ content: 'build 8 failed', via_webhook: hook.id }])
      expect(await post(hook.token, 'build 8 failed', 'build-8')).toEqual(real)
      expect((await db.query('SELECT idempotency_key, message_id FROM chat.group_webhook_deliveries WHERE webhook_id=$1', [hook.id])).rows)
        .toEqual([{ idempotency_key: 'build-8', message_id: real.message_id }])
    })
  })

  it('a retry of a delivered key gets its message back after the webhook hits its limit or is disabled; a new key does not', async () => {
    await inRollback(async () => {
      const room = await seedRoom()
      const hook = await create(room)
      const first = await post(hook.token, 'deploy 1 ok', 'deploy-1')
      expect(first).toMatchObject({ ok: true })
      for (let n = 2; n <= 20; n += 1) expect(await post(hook.token, `deploy ${n} ok`)).toMatchObject({ ok: true })
      expect(await post(hook.token, 'deploy 21 ok', 'deploy-21')).toMatchObject({ ok: false, error: 'rate_limited' })
      expect(await post(hook.token, 'deploy 1 ok', 'deploy-1')).toEqual(first)
      expect((await user(room.owner, 'SELECT * FROM chat.group_webhook_set_disabled($1,true,$2)', [hook.id, room.owner])).error).toBeUndefined()
      expect(await post(hook.token, 'deploy 1 ok', 'deploy-1')).toEqual(first)
      expect(await post(hook.token, 'deploy 1 failed', 'deploy-1')).toEqual({ ok: false, error: 'idempotency_conflict' })
      expect(await post(hook.token, 'deploy 21 ok', 'deploy-21')).toEqual({ ok: false, error: 'disabled' })
      expect((await db.query('SELECT count(*)::int AS n FROM chat.messages WHERE via_webhook=$1', [hook.id])).rows[0].n).toBe(20)
    })
  })

  it('targets are current members set on the webhook, copied to each post; when all have left nothing is sent', async () => {
    await inRollback(async () => {
      const room = await seedRoom()
      const hook = await create(room, '告警', [room.member, room.agent, room.member])
      expect(hook.target_user_ids).toEqual([room.member, room.agent])
      const sent = await post(hook.token, 'disk 95%')
      expect((await db.query('SELECT to_user_ids FROM chat.messages WHERE id=$1', [sent.message_id])).rows[0].to_user_ids).toEqual([room.member, room.agent])

      for (const targets of [[room.outsider], [randomUUID()], ['*']]) {
        const refused = await user(room.owner, 'SELECT * FROM chat.group_webhook_update($1,NULL,$2,$3)', [hook.id, targets, room.owner])
        expect(refused.error, String(targets)).toMatchObject({ code: '22023', message: 'group_webhook_target_not_member' })
      }
      const many = Array.from({ length: 21 }, () => randomUUID())
      await db.query('INSERT INTO identity.users(id,type,display_name) SELECT u, \'human\', \'m\' FROM unnest($1::text[]) u', [many])
      await db.query("INSERT INTO chat.chat_members(chat_id,user_id,role) SELECT $1, u, 'member' FROM unnest($2::text[]) u", [room.group, many])
      expect((await user(room.owner, 'SELECT * FROM chat.group_webhook_update($1,NULL,$2,$3)', [hook.id, many, room.owner])).error)
        .toMatchObject({ code: '22023', message: 'group_webhook_target_limit' })
      // NULL keeps the targets, an empty list clears them.
      expect((await user<Hook>(room.owner, 'SELECT * FROM chat.group_webhook_update($1,$2,NULL,$3)', [hook.id, '告警2', room.owner])).rows![0].target_user_ids)
        .toEqual([room.member, room.agent])

      // A target who left is dropped from later posts; with none left the post is refused, not sent untargeted.
      await db.query('DELETE FROM chat.chat_members WHERE chat_id=$1 AND user_id=$2', [room.group, room.agent])
      const fewer = await post(hook.token, 'disk 96%', 'alert-96')
      expect((await db.query('SELECT to_user_ids FROM chat.messages WHERE id=$1', [fewer.message_id])).rows[0].to_user_ids).toEqual([room.member])
      await db.query('DELETE FROM chat.chat_members WHERE chat_id=$1 AND user_id=$2', [room.group, room.member])
      expect(await post(hook.token, 'disk 97%')).toEqual({ ok: false, error: 'targets_left_group' })
      // A retried delivery of a message already sent still converges on it.
      expect(await post(hook.token, 'disk 96%', 'alert-96')).toEqual(fewer)
      const cleared = await user<Hook>(room.owner, "SELECT * FROM chat.group_webhook_update($1,NULL,'{}',$2)", [hook.id, room.owner])
      expect(cleared.rows![0].target_user_ids).toEqual([])
      const open = await post(hook.token, 'disk 97%')
      expect((await db.query('SELECT to_user_ids FROM chat.messages WHERE id=$1', [open.message_id])).rows[0].to_user_ids).toBeNull()
    })
  })

  it('wakes like a person: targeted agents are woken, untargeted reaches active listeners, a notice wakes nobody', async () => {
    await inRollback(async () => {
      const room = await seedRoom()
      const open = await create(room, '无指向')
      const people = await create(room, '只给人', [room.member])
      const agents = await create(room, '给 Codex', [room.passive])
      // #6860: the creation notices (no sender) wake no agent, even one listening to everything.
      for (const notice of await db.query("SELECT id FROM chat.messages WHERE chat_id=$1 AND content_type='system'", [room.group]).then((r) => r.rows)) {
        expect(await woken(notice.id)).toEqual([])
      }
      const untargeted = await post(open.token, 'nightly ok')
      expect(await woken(untargeted.message_id!)).toEqual([room.agent])
      expect(await delivered(untargeted.message_id!)).toEqual([room.agent])
      const toPeople = await post(people.token, 'for ops only')
      expect(await woken(toPeople.message_id!)).toEqual([])
      const toAgent = await post(agents.token, 'please look')
      expect(await woken(toAgent.message_id!)).toEqual([room.passive])
      expect(await delivered(toAgent.message_id!)).toEqual([room.passive])

      const inbox = await user(room.owner, `SELECT id, sender_user_id, sender_display_name, content, to_user_ids, via_webhook, via_webhook_name
        FROM identity.pull_agent_inbox_v2($1)`, [room.agent])
      expect(inbox.error).toBeUndefined()
      expect(inbox.rows).toEqual([{ id: untargeted.message_id, sender_user_id: null, sender_display_name: '无指向', content: 'nightly ok',
        to_user_ids: null, via_webhook: open.id, via_webhook_name: '无指向' }])
      expect((await user(room.owner, 'SELECT agent_user_id FROM identity.agents_with_inbox($1)', [[room.agent, room.passive]])).rows!
        .map((row) => row.agent_user_id).sort()).toEqual([room.agent, room.passive].sort())
    })
  })

  it('history, search and the channel message row name the webhook', async () => {
    await inRollback(async () => {
      const room = await seedRoom()
      const hook = await create(room, '告警')
      const posted = await post(hook.token, 'webhook says hello')
      const history = await user(room.member, 'SELECT id, sender_name FROM chat.message_history_as($1,$2) WHERE id=$3', [room.group, room.member, posted.message_id])
      expect(history.rows).toEqual([{ id: posted.message_id, sender_name: '告警' }])
      const search = await user(room.member, "SELECT id, sender_name FROM chat.message_search_as($1,'webhook says',$2)", [room.group, room.member])
      expect(search.rows).toEqual([{ id: posted.message_id, sender_name: '告警' }])
      // What the conversation channel carries for the message (chat.message_row).
      const { rows: [row] } = await db.query<{ m: Record<string, unknown> }>('SELECT chat.message_row($1) AS m', [posted.message_id])
      expect(row!.m).toMatchObject({ sender_user_id: null, via_webhook: hook.id, via_webhook_name: '告警' })
    })
  })
})

describe('webhooks bound to group topics', () => {
  async function openTopic(room: Room) {
    const result = await user<{ chat_id: string }>(room.owner,
      "SELECT chat_id FROM chat.create_topic($1,NULL,'Builds',ARRAY[$2,$3])", [room.group, room.passive, room.member])
    expect(result.error).toBeUndefined()
    return { ...room, group: result.rows![0].chat_id }
  }

  it('uses source authority and topic recipients, with one timeline and one wake on replay', async () => {
    await inRollback(async () => {
      const source = await seedRoom()
      const topic = await openTopic(source)
      const { owner, member, admin, agent, passive } = source
      const list = 'SELECT id FROM chat.group_webhooks_list($1,$2)'
      expect((await user(member, list, [topic.group, member])).error?.code).toBe('42501')
      const invalid = await user(owner, "SELECT id FROM chat.group_webhook_create($1,'Builds',ARRAY[$2],$3)",
        [topic.group, agent, owner])
      expect(invalid.error?.message).toContain('group_webhook_target_not_member')
      const hook = await create(topic, 'Builds', [passive], admin)
      expect(hook.chat_id).toBe(topic.group)
      expect((await user(owner, list, [source.group, owner])).rows).toEqual([])
      expect((await user(owner, list, [topic.group, owner])).rows).toEqual([{ id: hook.id }])
      expect(await notices(source)).toHaveLength(0)
      const first = await post(hook.token, 'Build done', 'build-1')
      expect(first.ok).toBe(true)
      expect(await post(hook.token, 'Build done', 'build-1')).toEqual(first)
      expect((await db.query('SELECT chat_id, to_user_ids FROM chat.messages WHERE via_webhook=$1', [hook.id])).rows)
        .toEqual([{ chat_id: topic.group, to_user_ids: [passive] }])
      expect(await woken(first.message_id!)).toEqual([passive])
      await db.query('DELETE FROM chat.chat_members WHERE chat_id=$1 AND user_id=$2', [topic.group, passive])
      expect(await post(hook.token)).toMatchObject({ ok: false, error: 'targets_left_group' })
    })
  })

  it('does not reroute new deliveries after a topic closes', async () => {
    await inRollback(async () => {
      const room = await seedRoom()
      const topic = await openTopic(room)
      const hook = await create(topic)
      await db.query("UPDATE chat.chats SET status='archived' WHERE id=$1", [topic.group])
      expect(await post(hook.token)).toMatchObject({ ok: false, error: 'group_unavailable' })
      expect((await db.query('SELECT id FROM chat.messages WHERE via_webhook=$1', [hook.id])).rows).toEqual([])
      expect((await user(room.owner, 'SELECT id FROM chat.group_webhooks_list($1,$2)', [topic.group, room.owner])).error?.code).toBe('42501')
    })
  })
})
