import { createRequire } from 'node:module'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

interface Client {
  connect(): Promise<void>
  end(): Promise<void>
  query<T = Record<string, unknown>>(sql: string, values?: unknown[]): Promise<{ rows: T[] }>
}
const { Client: PgClient } = createRequire(import.meta.url)('pg') as { Client: new (config: { connectionString: string }) => Client }
let db: Client
const OWNER = '24110000-0000-4000-8000-000000000001'
const OTHER = '24110000-0000-4000-8000-000000000002'
const AGENT = '24110000-0000-4000-8000-000000000003'
const GROUP = '24110000-0000-4000-8000-000000000004'
const SECOND = '24110000-0000-4000-8000-000000000005'
interface Row { id: string; chat_id: string; seq: string; scan_max_ingest_seq: string }

beforeAll(async () => {
  const connectionString = process.env.GUGU_INTEGRATION_DATABASE_URL ?? ''
  const url = new URL(connectionString)
  if (!['postgres:', 'postgresql:'].includes(url.protocol) || !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)) {
    throw new Error('agentWatermarkWokenGaps requires loopback PostgreSQL')
  }
  db = new PgClient({ connectionString })
  await db.connect()
  await db.query("SET statement_timeout = '10s'")
})
afterAll(async () => { await db?.end() })

async function rollback(body: () => Promise<void>): Promise<void> {
  await db.query('BEGIN')
  try { await body() } finally { await db.query('ROLLBACK') }
}
async function as(user: string): Promise<void> {
  await db.query('SET LOCAL ROLE authenticated')
  await db.query("SELECT set_config('request.jwt.claims', $1, true)", [JSON.stringify({ sub: user, role: 'authenticated' })])
}
async function seed(): Promise<void> {
  await db.query("INSERT INTO identity.users(id,type,display_name) VALUES ($1,'human','owner'),($2,'human','other')", [OWNER, OTHER])
  await db.query("INSERT INTO identity.gugu_devices(device_id,user_id,label,hostname,platform) VALUES ('watermark-2411',$1,'test','host','linux')", [OWNER])
  await db.query("INSERT INTO identity.users(id,type,display_name,owner_user_id,device_id) VALUES ($1,'agent','reader',$2,'watermark-2411')", [AGENT, OWNER])
  await db.query("INSERT INTO chat.chats(id,kind,name,creator_user_id) VALUES ($1,'group','first',$3),($2,'group','second',$3)", [GROUP, SECOND, OWNER])
  await db.query("INSERT INTO chat.chat_members(chat_id,user_id,role,listen_mode) SELECT c,u,'member','passive' FROM unnest($1::text[]) c CROSS JOIN unnest($2::text[]) u", [[GROUP, SECOND], [OWNER, OTHER, AGENT]])
}
/** One message per id, in order: `@` ones name the agent and wake it, the rest do not. */
async function send(chat: string, ids: string[], sender = OTHER): Promise<void> {
  for (const id of ids) {
    await db.query('INSERT INTO chat.messages(id,chat_id,sender_user_id,content,content_type,to_user_ids) VALUES ($1,$2,$3,$1,\'text\',$4)',
      [id, chat, sender, id.includes('@') ? [AGENT] : null])
  }
}
/** Reads the fixture as the test's own role, then returns to the caller's role. */
async function inspect<T>(sql: string, values: unknown[]): Promise<T> {
  const { rows: [{ role }] } = await db.query<{ role: string }>('SELECT current_user AS role')
  if (role === 'authenticated') await db.query('RESET ROLE')
  try { return (await db.query<T>(sql, values)).rows[0]! } finally { if (role === 'authenticated') await db.query('SET LOCAL ROLE authenticated') }
}
async function seqOf(id: string): Promise<string> {
  return (await inspect<{ seq: string }>('SELECT seq FROM chat.messages WHERE id=$1', [id])).seq
}
async function watermark(chat: string, user: string): Promise<string> {
  return (await inspect<{ last_read_seq: string }>('SELECT last_read_seq FROM chat.chat_members WHERE chat_id=$1 AND user_id=$2', [chat, user])).last_read_seq
}
async function read(chat: string, id: string, user = AGENT): Promise<void> {
  await db.query('SELECT identity.mark_read_on_deliver($1,$2,$3)', [chat, id, user])
}
async function pull(chat: string | null = null, afterSeq: number | null = null, limit = 80, cursor: Row | null = null, fence: string | null = null): Promise<Row[]> {
  return (await db.query<Row>('SELECT * FROM identity.pull_agent_inbox_v2($1,$2,$3,$4,$5,$6)',
    [AGENT, chat, afterSeq, limit, cursor ? { chat_id: cursor.chat_id, seq: Number(cursor.seq) } : null, fence])).rows
}
/** Every shape the host pulls in: whole inbox, one chat, after a seq, and small pages under one fence. */
async function everyPull(): Promise<string[][]> {
  const pages: string[] = []
  let cursor: Row | null = null
  let fence: string | null = null
  for (;;) {
    const rows = await pull(null, null, 2, cursor, fence)
    pages.push(...rows.map((row) => row.id))
    if (rows.length < 2) break
    cursor = rows.at(-1)!
    fence ??= cursor.scan_max_ingest_seq
  }
  return [
    (await pull()).map((row) => row.id),
    (await pull(GROUP)).map((row) => row.id),
    (await pull(SECOND)).map((row) => row.id),
    (await pull(GROUP, Number(await seqOf('g@4')))).map((row) => row.id),
    (await pull(null, null, 3)).map((row) => row.id),
    pages,
  ]
}

describe('agent watermark waits only on messages that woke the agent (mark_read_on_deliver)', () => {
  it('messages that did not wake the agent no longer hold its watermark', async () => rollback(async () => {
    await seed()
    await send(GROUP, ['quiet-1', 'quiet-2', 'quiet-3', 'g@1'])
    await as(OWNER)
    await read(GROUP, 'g@1')
    expect(await watermark(GROUP, AGENT)).toBe(await seqOf('g@1'))
  }))

  it('an earlier wake that is unread still holds it, and so does a wake refused for the agent', async () => rollback(async () => {
    await seed()
    await send(GROUP, ['g@1', 'quiet-1', 'g@2', 'g@3', 'quiet-2', 'g@4'])
    await db.query("INSERT INTO chat.message_agent_delivery_blocks(message_id,agent_user_id) VALUES ('g@3',$1)", [AGENT])
    await as(OWNER)
    await read(GROUP, 'g@2')
    expect(await watermark(GROUP, AGENT)).toBe('0')
    await read(GROUP, 'g@1')
    expect(await watermark(GROUP, AGENT)).toBe(await seqOf('g@1'))
    // g@3 was refused for the agent: clients count it as a recipient, so passing g@3 would show a read that never happened.
    await read(GROUP, 'g@4')
    expect(await watermark(GROUP, AGENT)).toBe(await seqOf('g@1'))
  }))

  it('a message refused while the agent was archived holds it too, though it never woke the agent', async () => rollback(async () => {
    await seed()
    await send(GROUP, ['g@1', 'refused', 'g@2'])
    await db.query("INSERT INTO chat.message_agent_delivery_blocks(message_id,agent_user_id) VALUES ('refused',$1)", [AGENT])
    await as(OWNER)
    await read(GROUP, 'g@1')
    await read(GROUP, 'g@2')
    expect(await watermark(GROUP, AGENT)).toBe(await seqOf('g@1'))
  }))

  it('a human reader keeps the old gate: any earlier unread message from someone else holds it', async () => rollback(async () => {
    await seed()
    await send(GROUP, ['quiet-1', 'quiet-2', 'g@1'])
    await as(OWNER)
    await read(GROUP, 'g@1', OWNER)
    expect(await watermark(GROUP, OWNER)).toBe('0')
    await read(GROUP, 'quiet-1', OWNER)
    expect(await watermark(GROUP, OWNER)).toBe(await seqOf('quiet-1'))
  }))

  it('pull hands over the same rows in the same order and pages, whatever the watermark', async () => rollback(async () => {
    await seed()
    await send(GROUP, ['quiet-1', 'g@1', 'quiet-2', 'g@2', 'g@3', 'quiet-3', 'g@4', 'g@5', 'quiet-4', 'g@6'])
    await send(SECOND, ['quiet-5', 's@1', 's@2', 'quiet-6', 's@3'])
    await as(OWNER)
    for (const [chat, id] of [[GROUP, 'g@1'], [GROUP, 'g@2'], [GROUP, 'g@4'], [SECOND, 's@1']] as const) await read(chat, id)
    expect(await watermark(GROUP, AGENT)).toBe(await seqOf('g@2'))
    expect(await watermark(SECOND, AGENT)).toBe(await seqOf('s@1'))
    const advanced = await everyPull()
    await db.query('RESET ROLE')
    await db.query('UPDATE chat.chat_members SET last_read_seq = 0 WHERE user_id = $1', [AGENT])
    await as(OWNER)
    expect(await everyPull()).toEqual(advanced)
    expect(advanced[0]).toEqual(['g@3', 'g@5', 'g@6', 's@2', 's@3'])
  }))
})
