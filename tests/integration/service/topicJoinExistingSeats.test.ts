import { randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

// 20261208110000_topic_join_existing_seats: a conversation write inserts a membership row only for people who have none.
// mark_read / mark_stream_read update the reader's row and take the conversation's line afterwards (in their AFTER
// triggers). A writer that holds the line and then inserted over that existing row (ON CONFLICT DO NOTHING still waits
// for the open update) closed the cycle: 40P01. Here one session holds the line as the writer does first, the reader's
// mark_stream_read is parked on it holding its row, and the writer then runs; it must neither wait for the reader nor
// deadlock. The control cells never touch the reader's row and pass before and after.
interface Client {
  connect(): Promise<void>
  end(): Promise<void>
  query<Row = Record<string, unknown>>(sql: string, values?: unknown[]): Promise<{ rows: Row[] }>
}
const { Client: PgClient } = createRequire(import.meta.url)('pg') as { Client: new (config: { connectionString: string }) => Client }
const url = (process.env.GUGU_INTEGRATION_DATABASE_URL ?? process.env.GUGU_DATABASE_URL ?? '').trim()
const clients: Client[] = []
const users: string[] = []
const chats: string[] = []
let admin: Client

async function connect(): Promise<Client> {
  const client = new PgClient({ connectionString: url })
  await client.connect()
  clients.push(client)
  await client.query("SET statement_timeout = '20s'")
  return client
}
const pidOf = async (client: Client) => (await client.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0]!.pid
async function blockedBy(pid: number, blocker: number, what: string): Promise<void> {
  const deadline = Date.now() + 5000
  while (Date.now() < deadline) {
    const { rows } = await admin.query<{ blocked: boolean }>('SELECT $2::integer=ANY(pg_blocking_pids($1::integer)) AS blocked', [pid, blocker])
    if (rows[0]!.blocked) return
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  throw new Error(`RIG-FAIL: ${what}`)
}
const outcome = (run: Promise<unknown>) => run.then(() => null, (error: { code?: string; message?: string }) => error.code ?? error.message ?? 'error')
async function asUser(client: Client, id: string) {
  await client.query('SET LOCAL ROLE authenticated')
  await client.query("SELECT set_config('request.jwt.claims',$1,true)", [JSON.stringify({ sub: id, role: 'authenticated' })])
}

async function people(n: number, type: 'human' | 'agent' = 'human', owner: string | null = null): Promise<string[]> {
  const ids = Array.from({ length: n }, () => randomUUID())
  if (type === 'human') users.push(...ids)
  if (type === 'human') {
    await admin.query("INSERT INTO auth.users(id,email) SELECT id::uuid, id || '@topic-join.invalid' FROM unnest($1::text[]) id", [ids])
  } else {
    await admin.query("INSERT INTO identity.gugu_devices(device_id,user_id,label,hostname,platform) SELECT 'device-' || id,$2,'topic join','fixture','linux' FROM unnest($1::text[]) id", [ids, owner])
  }
  await admin.query("INSERT INTO identity.users(id,type,display_name,owner_user_id,device_id) SELECT id,$2,'topic join',$3,CASE WHEN $2='agent' THEN 'device-' || id END FROM unnest($1::text[]) id ON CONFLICT (id) DO UPDATE SET type=EXCLUDED.type, owner_user_id=EXCLUDED.owner_user_id, device_id=EXCLUDED.device_id",
    [ids, type, owner])
  return ids
}
async function group(owner: string, members: string[]): Promise<string> {
  const id = randomUUID()
  chats.push(id)
  await admin.query("INSERT INTO chat.chats(id,kind,name,creator_user_id) VALUES ($1,'group','topic join',$2)", [id, owner])
  await admin.query("INSERT INTO chat.chat_members(chat_id,user_id,role) SELECT $1,u,CASE WHEN u=$2 THEN 'owner' ELSE 'member' END FROM unnest($3::text[]) u", [id, owner, [owner, ...members]])
  return id
}
async function send(client: Client, chat: string, sender: string, to: string[] = []): Promise<string> {
  const id = randomUUID()
  await asUser(client, sender)
  await client.query("SELECT chat.send_message_idempotent($1,$2,$3,$4::text[],'topic join','text',NULL,NULL,false,false)", [id, chat, sender, to])
  return id
}
async function topic(source: string, owner: string, members: string[]): Promise<string> {
  await admin.query('BEGIN')
  const root = await send(admin, source, owner)
  await admin.query('COMMIT')
  const id = randomUUID()
  chats.push(id)
  await admin.query("INSERT INTO chat.chats(id,kind,name,creator_user_id,source_chat_id,source_message_id) VALUES ($1,'topic','topic join',$2,$3,$4)", [id, owner, source, root])
  await admin.query("INSERT INTO chat.chat_members(chat_id,user_id,role) SELECT $1,u,CASE WHEN u=$2 THEN 'owner' ELSE 'member' END FROM unnest($3::text[]) u", [id, owner, [owner, ...members]])
  return id
}

// The writer holds the line (its first step), the reader's mark_stream_read parks on it holding the reader's row, then
// the writer runs and commits. Both must end without error.
async function readerParkedThen(chat: string, reader: string, write: (client: Client) => Promise<unknown>) {
  const writer = await connect(), read = await connect()
  const [writerPid, readPid] = await Promise.all([pidOf(writer), pidOf(read)])
  await writer.query('BEGIN')
  await writer.query('SELECT chat.lock_lines(ARRAY[$1])', [chat])
  await read.query('BEGIN')
  await asUser(read, reader)
  const { rows: [{ seq }] } = await admin.query<{ seq: string }>('SELECT next_message_seq - 1 AS seq FROM chat.chats WHERE id=$1', [chat])
  const marked = outcome(read.query("SELECT * FROM chat.mark_stream_read($1, 'main:' || $1, $2)", [chat, seq]).then(() => read.query('COMMIT')))
  await blockedBy(readPid, writerPid, 'mark_stream_read never queued behind the held line')
  const written = outcome(write(writer).then(() => writer.query('COMMIT')))
  const outcomes = { written: await written, marked: await marked }
  if (outcomes.written) await writer.query('ROLLBACK')
  if (outcomes.marked) await read.query('ROLLBACK')
  return outcomes
}
const seatOf = async (chat: string, user: string) =>
  (await admin.query<{ seat: Record<string, unknown> | null }>('SELECT to_jsonb(m) AS seat FROM chat.chat_members m WHERE chat_id=$1 AND user_id=$2', [chat, user])).rows[0]?.seat ?? null

beforeAll(async () => {
  const parsed = new URL(url)
  if (!['postgres:', 'postgresql:'].includes(parsed.protocol) || !['localhost', '127.0.0.1', '[::1]', '::1'].includes(parsed.hostname)) {
    throw new Error('topicJoinExistingSeats requires a disposable loopback PostgreSQL database')
  }
  admin = await connect()
})
afterAll(async () => {
  if (admin) {
    await admin.query('DELETE FROM chat.chats WHERE id=ANY($1::text[])', [chats])
    await admin.query('DELETE FROM chat.account_revision_heads WHERE user_id=ANY($1::text[])', [users])
    await admin.query('DELETE FROM auth.users WHERE id=ANY($1::uuid[])', [users])
  }
  await Promise.all(clients.map((client) => client.end()))
})

describe('a write over an existing membership row does not wait for the reader holding it', () => {
  it('in a topic, the reader sends from another session while marking it read', async () => {
    const [owner, reader] = await people(2)
    const g = await group(owner!, [reader!])
    const t = await topic(g, owner!, [reader!])
    expect(await readerParkedThen(t, reader!, (c) => send(c, t, reader!))).toEqual({ written: null, marked: null })
  })

  it('in a topic, someone addresses the reader while the reader marks it read', async () => {
    const [owner, reader, k] = await people(3)
    const g = await group(owner!, [reader!, k!])
    const t = await topic(g, owner!, [reader!, k!])
    expect(await readerParkedThen(t, reader!, (c) => send(c, t, k!, [reader!]))).toEqual({ written: null, marked: null })
  })

  it("in a topic, addressing an Agent that has no seat there does not wait for its owner's seat", async () => {
    const [owner, reader, k] = await people(3)
    const [agent] = await people(1, 'agent', reader!)
    const g = await group(owner!, [reader!, k!, agent!])
    const t = await topic(g, owner!, [reader!, k!])
    expect(await readerParkedThen(t, reader!, (c) => send(c, t, k!, [agent!]))).toEqual({ written: null, marked: null })
    expect(await seatOf(t, agent!)).not.toBeNull()
  })

  it('adding someone who is already in the group does not wait for their seat', async () => {
    const [owner, reader] = await people(2)
    const g = await group(owner!, [reader!])
    expect(await readerParkedThen(g, reader!, (c) => c.query("SELECT chat.insert_group_member($1,$2,'active',true)", [g, reader]))).toEqual({ written: null, marked: null })
    const { rows } = await admin.query<{ n: number }>("SELECT count(*)::int AS n FROM chat.messages WHERE chat_id=$1 AND client_message_id LIKE 'member-joined:%'", [g])
    expect(rows[0]!.n).toBe(0)
  })

  it('joining by link while already in the group does not wait for the own seat', async () => {
    const [owner, reader] = await people(2)
    const g = await group(owner!, [reader!])
    const { rows: [link] } = await admin.query<{ public_id: number; join_token: string }>('SELECT public_id, join_token FROM chat.chats WHERE id=$1', [g])
    expect(await readerParkedThen(g, reader!, (c) => asUser(c, reader!).then(() => c.query('SELECT * FROM chat.join_public_group($1,$2)', [link!.public_id, link!.join_token]))))
      .toEqual({ written: null, marked: null })
  })

  it('control cells, which never touch the reader row, are unchanged', async () => {
    const [owner, reader, k, late] = await people(4)
    const g = await group(owner!, [reader!, k!, late!])
    const t = await topic(g, owner!, [reader!, k!])
    for (const [chat, sender, to] of [[t, k!, []], [t, k!, ['*']], [t, k!, [late!]], [g, reader!, []], [g, k!, [reader!]]] as const) {
      expect(await readerParkedThen(chat, reader!, (c) => send(c, chat, sender, [...to]))).toEqual({ written: null, marked: null })
    }
  })
})

describe('who joins a topic, and with which row, is unchanged', () => {
  it('a first speaker and a first addressee get a member row at the message; existing rows are untouched', async () => {
    const [owner, reader, speaker, addressee] = await people(4)
    const g = await group(owner!, [reader!, speaker!, addressee!])
    const t = await topic(g, owner!, [reader!])
    await admin.query("UPDATE chat.chat_members SET is_pinned=true, notification_level='important', listen_mode=$3 WHERE chat_id=$1 AND user_id=$2", [t, reader, 'active'])
    const before = await seatOf(t, reader!)
    await admin.query('BEGIN')
    const id = await send(admin, t, speaker!, [addressee!, reader!, '*'])
    await admin.query('COMMIT')
    const { rows: [msg] } = await admin.query<{ ingest_seq: string }>('SELECT ingest_seq FROM chat.messages WHERE id=$1', [id])
    for (const who of [speaker!, addressee!]) {
      expect(await seatOf(t, who)).toMatchObject({ role: 'member', joined_ingest_seq: Number(msg!.ingest_seq) - 1, is_pinned: false, notification_level: 'all' })
    }
    expect(await seatOf(t, reader!)).toEqual(before)
    const { rows } = await admin.query<{ n: number }>('SELECT count(*)::int AS n FROM chat.chat_members WHERE chat_id=$1', [t])
    expect(rows[0]!.n).toBe(4)
  })

  it('a retained row of an identity that is not live is left as it is, with no join notice', async () => {
    const [owner] = await people(1)
    const [agent] = await people(1, 'agent', owner!)
    const g = await group(owner!, [agent!])
    // An archived Agent keeps its row but is not live in groups (identity.member_liveness.in_groups).
    await admin.query('UPDATE identity.member_liveness SET in_groups=false WHERE user_id=$1', [agent])
    const before = await seatOf(g, agent!)
    await admin.query("SELECT chat.insert_group_member($1,$2,'active',true)", [g, agent])
    expect(await seatOf(g, agent!)).toEqual(before)
    const { rows } = await admin.query<{ n: number }>("SELECT count(*)::int AS n FROM chat.messages WHERE chat_id=$1 AND client_message_id LIKE 'member-joined:%'", [g])
    expect(rows[0]!.n).toBe(0)
  })

  it('two messages addressing the same newcomer at once give one row and no error', async () => {
    const [owner, a, b, newcomer] = await people(4)
    const g = await group(owner!, [a!, b!, newcomer!])
    const t = await topic(g, owner!, [a!, b!])
    const [first, second] = [await connect(), await connect()]
    await Promise.all([first.query('BEGIN'), second.query('BEGIN')])
    const sent = await Promise.all([
      outcome(send(first, t, a!, [newcomer!]).then(() => first.query('COMMIT'))),
      outcome(send(second, t, b!, [newcomer!]).then(() => second.query('COMMIT'))),
    ])
    expect(sent).toEqual([null, null])
    const { rows } = await admin.query<{ n: number }>('SELECT count(*)::int AS n FROM chat.chat_members WHERE chat_id=$1 AND user_id=$2', [t, newcomer])
    expect(rows[0]!.n).toBe(1)
  })
})
