import { createFixtureGroup } from '../../support/groupFixture'
import { createHash, randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'

/**
 * 一个文件只有一份内容(迁移 20261203000000):
 *   · chat.file_replace_as:人和 agent 同一条路;条目 id 不变、version 永远是 1;文本文件、不是成员:拒,一个字都不写;
 *     写者报它读到文件时的 updated_at;之后被改过就拒(DETAIL = 现在的 updated_at),什么都不报也拒;
 *   · @@@legacy-shim:只报 expected_version 的老客户端不加锁;chat.workspace_versions_as / workspace_version_as 回现在这一份,编号 1;
 *   · 桶:没人指向的对象任何成员都能删,仍被指向的照旧只有上传者能删(谓词),真正的读删只经服务。
 * 每条否定配正对照;每条用例 BEGIN…ROLLBACK。
 */
interface DatabaseClient {
  connect(): Promise<void>
  end(): Promise<void>
  query<Row = Record<string, unknown>>(sql: string, values?: unknown[]): Promise<{ rows: Row[]; rowCount: number | null }>
}
const { Client } = createRequire(import.meta.url)('pg') as {
  Client: new (config: { connectionString: string }) => DatabaseClient
}
let database: DatabaseClient
let owner: string
let member: string
let outsider: string
let agent: string

async function asUser(id: string) {
  await database.query('SET LOCAL role TO authenticated')
  await database.query("SELECT set_config('request.jwt.claims', $1, true)", [JSON.stringify({ sub: id, role: 'authenticated' })])
}
async function asServiceRole() {
  await database.query('SET LOCAL role TO service_role')
}
async function asService() {
  await database.query('RESET role')
}
type Refusal = { message: string; hint?: string; detail?: string; code?: string }
async function refused(sql: string, values: unknown[] = []): Promise<Refusal> {
  await database.query('SAVEPOINT expected_failure')
  try {
    await database.query(sql, values)
  } catch (error) {
    await database.query('ROLLBACK TO SAVEPOINT expected_failure')
    return error as Refusal
  }
  await database.query('RELEASE SAVEPOINT expected_failure')
  throw new Error(`expected failure, but succeeded: ${sql}`)
}
async function fails(sql: string, values: unknown[] = []): Promise<string> {
  return (await refused(sql, values)).message
}
async function human(name: string): Promise<string> {
  await asService()
  const id = randomUUID()
  await database.query(`INSERT INTO auth.users (id,aud,role,email,raw_app_meta_data,raw_user_meta_data,created_at,updated_at)
    VALUES ($1,'authenticated','authenticated',$2,'{"provider":"email","providers":["email"]}','{}',now(),now())`,
  [id, `${id}@workspace-file-content.invalid`])
  await database.query(`INSERT INTO identity.users (id, type, display_name) VALUES ($1,'human',$2)
    ON CONFLICT (id) DO UPDATE SET display_name = EXCLUDED.display_name`, [id, name])
  await database.query(`INSERT INTO identity.gugu_devices (device_id,user_id,label,hostname,platform)
    VALUES ($1,$2,'file-content fixture','fixture','darwin')`, [`dev-${id}`, id])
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
    id, 'File content', creator, JSON.stringify(initial.map((user_id) => ({ user_id, role: 'member' }))),
  ])
  await asService()
  return id
}
const PPTX = 'application/vnd.openxmlformats-officedocument.presentationml.presentation'
/** 一个对象进 workspace 桶(上传者 = 路径第二段),返回它的 pointer。 */
async function object(chatId: string, by: string, name = 'deck.pptx'): Promise<string> {
  const pointer = `${chatId}/${by}/${randomUUID()}-${name}`
  await asService()
  await database.query(`INSERT INTO storage.objects (bucket_id, name) VALUES ('workspace',$1)`, [pointer])
  return pointer
}
/** 一个二进制文件:对象进桶以后 INSERT 一条指它的条目(服务端直接插,created_by = by)。 */
async function binary(chatId: string, by: string): Promise<{ id: string; pointer: string }> {
  const pointer = await object(chatId, by)
  await asService()
  const { rows } = await database.query<{ id: string }>(
    `INSERT INTO chat.workspace_items (chat_id, kind, filename, content_type, blob_id, size_bytes, source_message_ids, created_by)
     VALUES ($1,'file','deck.pptx',$2,chat.file_blob_for_object('workspace',$3),100,'{}',$4) RETURNING id`,
    [chatId, PPTX, pointer, by],
  )
  return { id: rows[0]!.id, pointer }
}
async function document(chatId: string, by: string, body = 'body'): Promise<string> {
  await asService()
  const { rows } = await database.query<{ id: string }>(
    `INSERT INTO chat.workspace_items (chat_id, kind, filename, content_type, inline_text, size_bytes, source_message_ids, created_by)
     VALUES ($1,'document','notes.md','text/markdown',$3,octet_length($3),'{}',$2) RETURNING id`,
    [chatId, by, body],
  )
  return rows[0]!.id
}
/** A stored file whose bytes are now another workspace object (written directly, as the server). */
async function replace(itemId: string, by: string, pointer: string): Promise<void> {
  await asService()
  await database.query(`UPDATE chat.workspace_items SET blob_id = chat.file_blob_for_object('workspace',$2), updated_by = $3 WHERE id = $1`, [itemId, pointer, by])
}
/** The stamp a writer names, as the database spells it (and as a conflict's DETAIL spells it). */
async function stamp(itemId: string): Promise<string> {
  await asService()
  return (await database.query<{ at: string }>("SELECT to_json(updated_at)#>>'{}' AS at FROM chat.workspace_items WHERE id = $1", [itemId])).rows[0]!.at
}
const sha = (text: string) => createHash('sha256').update(text).digest('hex')
/** What the attachments function does once it has read the bytes: an upload registered for `by` (service_role). */
async function upload(by: string, content: string, type = 'application/pdf', size = 100): Promise<{ key: string; blob: string }> {
  const key = `staging/${by}/${randomUUID()}`
  await asServiceRole()
  const { rows } = await database.query<{ blob_id: string }>('SELECT * FROM chat.file_blob_register($1,$2,$3,$4,$5)', [by, key, sha(content), size, type])
  await asService()
  return { key, blob: rows[0]!.blob_id }
}
async function placed(chatId: string, by: string, name: string): Promise<{ id: string; blob: string }> {
  const { key, blob } = await upload(by, `${name}-${randomUUID()}`)
  await asUser(by)
  const { rows } = await database.query<{ id: string }>('SELECT id FROM chat.file_place_as($1,$2,$3,$4)', [key, chatId, by, name])
  await asService()
  return { id: rows[0]!.id, blob }
}
const FILE_REPLACE = 'SELECT * FROM chat.file_replace_as($1,$2,$3,$4,$5)'

beforeAll(async () => {
  const url = new URL(process.env.GUGU_INTEGRATION_DATABASE_URL ?? process.env.GUGU_DATABASE_URL ?? '')
  if (!['postgres:', 'postgresql:'].includes(url.protocol) || !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) {
    throw new Error('workspaceFileContent.test requires a loopback PostgreSQL database')
  }
  database = new Client({ connectionString: url.href })
  await database.connect()
})
afterAll(async () => { await database?.end() })
beforeEach(async () => {
  await database.query('BEGIN')
  owner = await human('Owner')
  member = await human('Member')
  outsider = await human('Outsider')
  agent = await agentOf(owner, 'Owner Agent')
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

describe('chat.file_replace_as:谁换、拒什么', () => {
  it('人换内容:条目 id 不变、version 照旧是 1、换成新上传的 blob、作者记下', async () => {
    const group = await newGroup(owner, [member])
    const file = await placed(group, owner, 'a.pdf')
    const next = await upload(member, `next-${randomUUID()}`)
    await asUser(member)
    expect((await database.query(FILE_REPLACE, [next.key, file.id, member, null, await stamp(file.id)])).rows[0])
      .toMatchObject({ id: file.id, version: 1, updated_by: member })
    await asService()
    expect((await database.query<{ blob_id: string }>('SELECT blob_id FROM chat.workspace_items WHERE id = $1', [file.id])).rows[0]!.blob_id).toBe(next.blob)
  })

  it('agent 走同一条路,写入记在 agent 名下;它的主人不能冒充别人的 agent', async () => {
    const group = await newGroup(owner, [agent, member])
    const file = await placed(group, member, 'a.pdf')
    const next = await upload(owner, `next-${randomUUID()}`)
    await asUser(owner)
    expect((await database.query(FILE_REPLACE, [next.key, file.id, agent, null, await stamp(file.id)])).rows[0]).toMatchObject({ version: 1, updated_by: agent })
    const other = await upload(member, `other-${randomUUID()}`)
    await asUser(member)
    expect(await fails(FILE_REPLACE, [other.key, file.id, agent, 1, null])).toMatch(/Not allowed to act as/)
  })

  it('拒:文本文件、不是成员 —— 条目没动', async () => {
    const group = await newGroup(owner, [member])
    const file = await placed(group, owner, 'a.pdf')
    const doc = await document(group, owner)
    const next = await upload(owner, `next-${randomUUID()}`)
    await asUser(owner)
    expect(await fails(FILE_REPLACE, [next.key, doc, owner, 1, null])).toMatch(/Document replacement is not prepared/)
    const theirs = await upload(outsider, `theirs-${randomUUID()}`)
    await asUser(outsider)
    expect(await fails(FILE_REPLACE, [theirs.key, file.id, outsider, 1, null])).toMatch(/workspace item not found/)
    await asService()
    expect((await database.query<{ blob_id: string }>('SELECT blob_id FROM chat.workspace_items WHERE id = $1', [file.id])).rows[0]!.blob_id).toBe(file.blob)
  })
})

describe('chat.file_replace_as:写锁是 updated_at', () => {
  it('报的是读到时的 updated_at:对得上就换,换了以后 updated_at 变;过时的拒(DETAIL = 现在的),什么都不报也拒', async () => {
    const group = await newGroup(owner, [member])
    const file = await placed(group, member, 'a.pdf')
    const read = await stamp(file.id)
    const mine = await upload(member, `mine-${randomUUID()}`)
    await asUser(member)
    await database.query(FILE_REPLACE, [mine.key, file.id, member, null, read])
    const now = await stamp(file.id)
    expect(now).not.toBe(read)

    // Someone who read it before that change: refused, told the stamp it has now.
    const theirs = await upload(owner, `theirs-${randomUUID()}`)
    await asUser(owner)
    expect(await refused(FILE_REPLACE, [theirs.key, file.id, owner, null, read]))
      .toMatchObject({ hint: 'workspace_version_conflict', detail: now })
    expect(await refused(FILE_REPLACE, [theirs.key, file.id, owner, null, null]))
      .toMatchObject({ hint: 'workspace_version_conflict', detail: now })
    await asService()
    expect((await database.query<{ blob_id: string }>('SELECT blob_id FROM chat.workspace_items WHERE id = $1', [file.id])).rows[0]!.blob_id).toBe(mine.blob)
    // 对照:报了现在的那个就换得进去。
    await asUser(owner)
    expect((await database.query<{ version: number; updated_by: string }>(FILE_REPLACE, [theirs.key, file.id, owner, null, now])).rows[0])
      .toMatchObject({ version: 1, updated_by: owner })
  })

  it('@@@legacy-shim:只报 expected_version 的写者不加锁 —— 读到以后被人改过也照换', async () => {
    const group = await newGroup(owner, [member])
    const file = await placed(group, member, 'a.pdf')
    const first = await upload(owner, `first-${randomUUID()}`)
    const read = await stamp(file.id)
    await asUser(owner)
    await database.query(FILE_REPLACE, [first.key, file.id, owner, null, read])
    const old = await upload(member, `old-${randomUUID()}`)
    await asUser(member)
    expect((await database.query<{ version: number }>(FILE_REPLACE, [old.key, file.id, member, 1, null])).rows[0]!.version).toBe(1)
    await asService()
    expect((await database.query<{ blob_id: string }>('SELECT blob_id FROM chat.workspace_items WHERE id = $1', [file.id])).rows[0]!.blob_id).toBe(old.blob)
  })
})

describe('@@@legacy-shim:老客户端读「历史」读到的是现在这一份', () => {
  it('workspace_versions_as 只回一行 n = 1,pointer 是现在的;workspace_version_as 问哪一版都回现在的内容;不是成员被拒', async () => {
    const group = await newGroup(owner, [member, agent])
    const file = await binary(group, owner)
    const next = await object(group, owner)
    await replace(file.id, owner, next)
    await asUser(owner)
    expect((await database.query<{ n: number; pointer: string; made_by: string }>('SELECT n, pointer, made_by FROM chat.workspace_versions_as($1,$2)', [file.id, agent])).rows)
      .toEqual([{ n: 1, pointer: next, made_by: owner }])
    for (const n of [1, 2, 9]) {
      await asUser(member)
      expect((await database.query('SELECT n, pointer, inline_text FROM chat.workspace_version_as($1,$2,$3)', [file.id, member, n])).rows)
        .toEqual([{ n: 1, pointer: next, inline_text: null }])
    }
    const doc = await document(group, owner, '# now')
    await asUser(member)
    expect((await database.query('SELECT n, pointer, inline_text FROM chat.workspace_version_as($1,$2,5)', [doc, member])).rows)
      .toEqual([{ n: 1, pointer: null, inline_text: '# now' }])
    await asUser(outsider)
    expect(await fails('SELECT * FROM chat.workspace_versions_as($1,$2)', [file.id, outsider])).toMatch(/workspace item not found/)
    await asUser(outsider)
    expect(await fails('SELECT * FROM chat.workspace_version_as($1,$2,1)', [file.id, outsider])).toMatch(/workspace item not found/)
  })

  it('version 列永远是 1:谁也写不成别的(workspace_items_version_legacy),历史表没了', async () => {
    const group = await newGroup(owner, [member])
    const file = await binary(group, owner)
    await asService()
    expect(await refused('UPDATE chat.workspace_items SET version = 2 WHERE id = $1', [file.id]))
      .toMatchObject({ code: '23514', constraint: 'workspace_items_version_legacy' })
    expect((await database.query("SELECT to_regclass('chat.workspace_item_versions') AS t")).rows[0]).toEqual({ t: null })
  })
})

describe('桶:没人指向的对象', () => {
  it('workspace_pointer_in_use 只认文件:换内容后、删文件后,原来的对象都成了没人指向', async () => {
    const group = await newGroup(owner, [member])
    const file = await binary(group, owner)
    const next = await object(group, member)
    const stray = await object(group, member)
    await replace(file.id, owner, next)
    await asUser(owner)
    const inUse = async (p: string) => (await database.query<{ used: boolean }>('SELECT chat.workspace_pointer_in_use($1) AS used', [p])).rows[0]!.used
    expect(await inUse(file.pointer)).toBe(false)
    expect(await inUse(next)).toBe(true)
    expect(await inUse(stray)).toBe(false)
    await asUser(owner)
    await database.query('SELECT id FROM chat.workspace_delete_as($1,$2)', [file.id, owner])
    await asUser(owner)
    expect(await inUse(next)).toBe(false)
  })

  it('preserves reference/membership predicates while physical Storage reads and deletes require the managed service', async () => {
    await database.query("SELECT set_config('storage.allow_delete_query','true',true)")
    const group = await newGroup(owner, [member])
    const file = await binary(group, owner)
    const stray = await object(group, owner, 'stray.png')
    const policy = async (who: string, name: string) => {
      await asUser(who)
      // Evaluate the historical predicate with this actor's claims independently of the new restrictive gate.
      // Actual authenticated Storage access is asserted separately below; this is not an allowed DELETE.
      await asService()
      const { rows } = await database.query<{ allowed: boolean }>(
        `SELECT (bucket_id = 'workspace'
                 AND chat.is_member((storage.foldername(name))[1])
                 AND ((storage.foldername(name))[2] = auth.uid()::TEXT OR NOT chat.workspace_pointer_in_use(name))) AS allowed
           FROM storage.objects WHERE name = $1 AND chat.is_member((storage.foldername(name))[1])`, [name])
      return rows[0]?.allowed ?? null
    }
    expect(await policy(member, stray)).toBe(true)
    expect(await policy(member, file.pointer)).toBe(false)
    expect(await policy(owner, file.pointer)).toBe(true)
    expect(await policy(outsider, stray)).toBe(null)
    for (const who of [owner, member, outsider]) {
      await asUser(who)
      expect((await database.query('SELECT name FROM storage.objects WHERE name=ANY($1)', [[stray, file.pointer]])).rows).toEqual([])
      expect((await database.query('DELETE FROM storage.objects WHERE name=ANY($1) RETURNING name', [[stray, file.pointer]])).rows).toEqual([])
    }
    await asUser(member)
    expect((await database.query('SELECT id FROM chat.workspace_get_as($1,$2)', [file.id, member])).rows).toEqual([{ id: file.id }])
    await asUser(outsider)
    expect(await fails('SELECT id FROM chat.workspace_get_as($1,$2)', [file.id, outsider])).toMatch(/workspace item not found/)
    // 策略本身就是这一句:库里的定义与上面判的式子相同
    await asService()
    const { rows } = await database.query<{ qual: string }>(
      `SELECT pg_get_expr(polqual, polrelid) AS qual FROM pg_policy WHERE polname = 'workspace_delete_owner'`)
    expect(rows[0]!.qual).toMatch(/workspace_pointer_in_use\(name\)/)
  })
})
