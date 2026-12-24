import { createFixtureGroup } from '../../support/groupFixture'
import { randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { registeredUpload } from '../../support/registeredUpload'

/**
 * 附件的两个竞态,两个连接各自提交(复核实测过的那两组):
 *   · 换内容 vs 发一条关于这个文件的附件(一个文件 = 一个对象,20261203000000):换内容那边(file_replace_as)
 *     拿着条目还没提交,这边按旧内容的信封发 ⇒ 排在它后面,拿到锁时看得见新内容,信封对不上,拒;反过来这边先到,
 *     换内容等这边提交,消息的正文是它发出时的样子。
 *   · 回收领取 vs 正在用它的写:一个事务先用上 blob X(FOR SHARE)、接着又让 X 失去一个引用(要写 X 的回收队列行),
 *     领取那边已经锁住了 X 的队列行 ⇒ 领取锁不到 X 就跳过这一轮(SKIP LOCKED),不等、不成环;下一轮再核,还有人用就出队。
 * 夹具要提交,另一个连接才看得见;用完按确切 id 删(对话、这里建的 blob)。
 * 回收队列全库共享:这里提交的到期行只在拿着 advisory 锁 tests:file_blob_gc 的时候存在,别的文件领任务前先拿同一把锁。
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
let other: DatabaseClient
let monitor: DatabaseClient
const chats: string[] = []
const pointers: string[] = []
const GC_LOCK = `hashtextextended('tests:file_blob_gc', 0)`

async function asUser(id: string, db = database) {
  await db.query('SET LOCAL role TO authenticated')
  await db.query("SELECT set_config('request.jwt.claims', $1, true)", [JSON.stringify({ sub: id, role: 'authenticated' })])
}
async function asOwner(db = database) {
  await db.query('RESET role')
}
async function human(name: string): Promise<string> {
  await asOwner()
  const id = randomUUID()
  await database.query(`INSERT INTO auth.users (id,aud,role,email,raw_app_meta_data,raw_user_meta_data,created_at,updated_at)
    VALUES ($1,'authenticated','authenticated',$2,'{"provider":"email","providers":["email"]}','{}',now(),now())`,
  [id, `${id}@message-file-refs-concurrency.invalid`])
  await database.query(`INSERT INTO identity.users (id, type, display_name) VALUES ($1,'human',$2)
    ON CONFLICT (id) DO UPDATE SET display_name = EXCLUDED.display_name`, [id, name])
  return id
}
async function newGroup(creator: string, initial: string[]): Promise<string> {
  const id = randomUUID()
  await asUser(creator)
  await createFixtureGroup(database, [
    id, 'Message file refs concurrency', creator, JSON.stringify(initial.map((user_id) => ({ user_id, role: 'member' }))),
  ])
  await asOwner()
  chats.push(id)
  return id
}
async function object(chatId: string, by: string): Promise<string> {
  const pointer = `${chatId}/${by}/${randomUUID()}.bin`
  await asOwner()
  await database.query(`INSERT INTO storage.objects (bucket_id, name, metadata) VALUES ('workspace',$1,'{"size":1,"mimetype":"application/octet-stream"}')`, [pointer])
  pointers.push(pointer)
  return pointer
}
async function binary(chatId: string, by: string, pointer?: string, filename = 'deck.bin'): Promise<string> {
  const at = pointer ?? await object(chatId, by)
  await asOwner()
  // Like every writer, the row takes its blob (FOR SHARE until commit).
  const blob = (await database.query<{ id: string }>(`SELECT chat.file_blob_for_object('workspace',$1) AS id`, [at])).rows[0]!.id
  await database.query('SELECT chat.file_blob_take($1)', [blob])
  const { rows } = await database.query<{ id: string }>(
    `INSERT INTO chat.workspace_items (chat_id, kind, filename, content_type, blob_id, size_bytes, source_message_ids, created_by)
     VALUES ($1,'file',$2,'application/octet-stream',$3,1,'{}',$4) RETURNING id`, [chatId, filename, blob, by])
  return rows[0]!.id
}
/** New content: a committed upload of `size` bytes (@@@legacy-shim: version only, no stamp). */
const REPLACE = 'SELECT size_bytes FROM chat.file_replace_as($1,$2,$3,1)'
const uploads: { key: string; blob: string }[] = []
async function upload(by: string, size: number): Promise<string> {
  await asOwner()
  uploads.push(await registeredUpload(database, by, size))
  return uploads.at(-1)!.key
}
const SEND = 'SELECT id FROM chat.send_message_idempotent($1,$2,$3,$4,$5,$6,NULL,NULL,false,false,NULL,$7,$8,NULL)'

/**
 * Until the statement on backend `pid` settles, or the database says it waits on a lock: a fact, read on `monitor`
 * (never a wall clock). The poll only sets how often it is read.
 */
async function waitingOn(pid: number, pending: Promise<unknown>): Promise<string> {
  let state = 'pending'
  pending.then(() => (state = 'settled'), () => (state = 'failed'))
  for (;;) {
    if (state !== 'pending') return state
    const { rows } = await monitor.query<{ t: string | null; e: string | null }>(
      'SELECT wait_event_type AS t, wait_event AS e FROM pg_stat_activity WHERE pid = $1', [pid])
    if (rows[0]?.t === 'Lock') return `waiting on ${rows[0].e}`
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}
const pidOf = async (db: DatabaseClient) => (await db.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0]!.pid
/** The error a pending statement ended with (message | hint), or 'ok'. */
const outcome = (pending: Promise<unknown>) =>
  pending.then(() => 'ok', (error: Error & { hint?: string }) => `${error.message} | hint: ${error.hint ?? ''}`)

beforeAll(async () => {
  const url = new URL(process.env.GUGU_INTEGRATION_DATABASE_URL ?? process.env.GUGU_DATABASE_URL ?? '')
  if (!['postgres:', 'postgresql:'].includes(url.protocol) || !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) {
    throw new Error('messageFileRefsConcurrency.test requires a loopback PostgreSQL database')
  }
  database = new Client({ connectionString: url.href })
  other = new Client({ connectionString: url.href })
  // Never switches role: a connection as authenticated cannot see other backends' waits.
  monitor = new Client({ connectionString: url.href })
  await Promise.all([database.connect(), other.connect(), monitor.connect()])
})
afterAll(async () => {
  if (!database) return
  await Promise.all([database, other].map(db => db.query('ROLLBACK').catch(() => undefined)))
  // 只删这里建的对话(条目、消息随它走)和这里的 pointer 的 blob(回收队列行随它走);测试号留在用完即弃的库里。
  for (const chat of chats) await database.query('DELETE FROM chat.chats WHERE id = $1', [chat])
  await database.query(`DELETE FROM chat.file_blobs WHERE bucket_id = 'workspace' AND object_name = ANY($1)`, [pointers])
  await database.query('DELETE FROM chat.file_blob_uploads WHERE staging_key = ANY($1)', [uploads.map(u => u.key)])
  await database.query('DELETE FROM chat.file_blobs WHERE id = ANY($1::uuid[])', [uploads.map(u => u.blob)])
  await Promise.all([database.end(), other.end(), monitor.end()])
})

describe('换内容 vs 发一条关于这个文件的附件', () => {
  /** A committed file and the envelope a message about it carries now. */
  async function committedFile(owner: string, group: string): Promise<{ file: string; envelope: string }> {
    await database.query('BEGIN')
    const file = await binary(group, owner)
    const envelope = (await database.query<{ e: string }>('SELECT chat.workspace_item_envelope($1) AS e', [file])).rows[0]!.e
    await database.query('COMMIT')
    return { file, envelope }
  }
  const sizeOf = async (file: string) =>
    (await database.query<{ size_bytes: string }>('SELECT size_bytes FROM chat.workspace_items WHERE id = $1', [file])).rows[0]!.size_bytes

  it('换内容的先到、拿着:按旧内容发的那条排在它后面,拿到锁时看得见新内容 ⇒ 信封对不上,拒;对照:发的先到、拿着 ⇒ 换内容等它,消息留着发出时的正文', async () => {
    await database.query('BEGIN')
    const owner = await human('Race owner')
    const member = await human('Race member')
    const group = await newGroup(owner, [member])
    await database.query('COMMIT')
    const a = await committedFile(owner, group)
    const b = await committedFile(owner, group)
    const databasePid = await pidOf(database)
    const otherPid = await pidOf(other)

    // ① other 把 a 换成 99 字节,事务开着;database 按旧内容(1 字节)的信封发一条关于 a 的附件。
    const forA = await upload(owner, 99)
    await other.query('BEGIN')
    await asUser(owner, other)
    expect((await other.query<{ size_bytes: string }>(REPLACE, [forA, a.file, owner])).rows[0]!.size_bytes).toBe('99')
    await database.query('BEGIN')
    await asUser(member)
    const sending = database.query(SEND, [randomUUID(), group, member, [], a.envelope, 'attachment', a.file, null])
    const sent = outcome(sending)
    let sendResult: string
    try {
      expect(await waitingOn(databasePid, sending)).toMatch(/^waiting on /)
      expect((await monitor.query<{ blocked: boolean }>('SELECT $2::integer = ANY(pg_blocking_pids($1::integer)) AS blocked', [databasePid, otherPid])).rows[0]!.blocked).toBe(true)
    } finally {
      await other.query('COMMIT')
      sendResult = await sent
      await database.query('ROLLBACK')
    }
    expect(sendResult).toMatch(/hint: message_file_envelope$/)
    expect(await sizeOf(a.file)).toBe('99')

    // ② 对照:database 先发一条关于 b 的附件、事务开着;other 换 b 的内容,等它提交。
    const forB = await upload(owner, 99)
    await database.query('BEGIN')
    await asUser(member)
    const messageId = randomUUID()
    await database.query(SEND, [messageId, group, member, [], b.envelope, 'attachment', b.file, null])
    await other.query('BEGIN')
    await asUser(owner, other)
    const replacing = other.query(REPLACE, [forB, b.file, owner])
    const replaced = outcome(replacing)
    let replaceResult: string
    try {
      expect(await waitingOn(otherPid, replacing)).toMatch(/^waiting on /)
    } finally {
      await database.query('COMMIT')
      replaceResult = await replaced
      await other.query('COMMIT')
    }
    expect(replaceResult).toBe('ok')
    await asOwner()
    expect(await sizeOf(b.file)).toBe('99')
    const { rows: [message] } = await database.query<{ content: string; file_item_id: string; file_version: number }>(
      'SELECT content, file_item_id, file_version FROM chat.messages WHERE id = $1', [messageId])
    expect(message).toEqual({ content: b.envelope, file_item_id: b.file, file_version: 1 })
  })
})

describe('回收领取 vs 正在用它的写(复核 L11 建议:SKIP LOCKED)', () => {
  it('一个事务先用上 X、再让 X 失去一个引用;领取在两步之间:锁不到 X 就跳过这一轮、不等,写的那边照常提交(不死锁);下一轮核出还有人用,出队', async () => {
    await monitor.query(`SELECT pg_advisory_lock(${GC_LOCK})`)
    try {
      await database.query('BEGIN')
      const owner = await human('GC owner')
      const mate = await human('GC mate')
      const group = await newGroup(owner, [mate])
      const pointer = await object(group, owner)
      const d1 = await binary(group, owner, pointer, 'd1.bin')
      const d2 = await binary(group, owner, pointer, 'd2.bin')
      await database.query('DELETE FROM chat.workspace_items WHERE id = $1', [d2])
      const blob = (await database.query<{ id: string }>(`SELECT id FROM chat.file_blobs WHERE bucket_id = 'workspace' AND object_name = $1`, [pointer])).rows[0]!.id
      await database.query(`UPDATE chat.file_blob_gc SET next_attempt_at = now() - interval '1 second' WHERE blob_id = $1`, [blob])
      await database.query('COMMIT')
      const otherPid = await pidOf(other)
      const claim = async () => {
        await other.query('BEGIN')
        await other.query('SET LOCAL role TO service_role')
        const pending = other.query<{ blob_id: string }>('SELECT blob_id FROM chat.file_blob_gc_claim(50, 600)')
        const state = await waitingOn(otherPid, pending)
        const rows = state === 'settled' ? (await pending).rows.map((r) => r.blob_id) : []
        return { state, rows, pending }
      }

      // T(database):用上 X(又一行带它的 pointer ⇒ FOR SHARE),事务开着。
      await database.query('BEGIN')
      await binary(group, owner, pointer, 'd3.bin')
      // C(other):领。锁不到 X ⇒ 跳过,不等。
      const first = await claim()
      try {
        expect(first.state, '领取不等').toBe('settled')
        expect(first.rows, '这一轮跳过 X').not.toContain(blob)
      } finally {
        if (first.state !== 'settled') await database.query('ROLLBACK')
        await first.pending.catch(() => undefined)
        await other.query('COMMIT').catch(() => undefined)
      }
      // T 接着让 X 失去一个引用(写 X 的队列行):不撞环。
      await database.query('DELETE FROM chat.workspace_items WHERE id = $1', [d1])
      await database.query('COMMIT')
      const state = async () => (await database.query<{ state: string; queued: boolean; using: string }>(
        `SELECT b.state, EXISTS (SELECT 1 FROM chat.file_blob_gc g WHERE g.blob_id = b.id) AS queued,
                (SELECT count(*) FROM chat.workspace_items w WHERE w.blob_id = b.id)::text AS using
           FROM chat.file_blobs b WHERE b.id = $1`, [blob])).rows[0]
      expect(await state()).toEqual({ state: 'live', queued: true, using: '1' })

      // 下一轮(到期了、没人拿着):核出还有人用 ⇒ 出队,不领。
      await database.query(`UPDATE chat.file_blob_gc SET next_attempt_at = now() - interval '1 second' WHERE blob_id = $1`, [blob])
      const second = await claim()
      await other.query('COMMIT')
      expect(second.state).toBe('settled')
      expect(second.rows).not.toContain(blob)
      expect(await state()).toEqual({ state: 'live', queued: false, using: '1' })
    } finally {
      await database.query('ROLLBACK').catch(() => undefined)
      await monitor.query(`SELECT pg_advisory_unlock(${GC_LOCK})`)
    }
  })
})
