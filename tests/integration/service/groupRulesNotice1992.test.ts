import { Client } from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

let db: Client

beforeAll(async () => {
  const connectionString = process.env.GUGU_INTEGRATION_DATABASE_URL ?? ''
  const url = new URL(connectionString)
  if (!['postgres:', 'postgresql:'].includes(url.protocol) || !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)) {
    throw new Error('groupRulesNotice1992 requires loopback PostgreSQL')
  }
  db = new Client({ connectionString })
  await db.connect()
  await db.query("SET statement_timeout = '10s'")
})
afterAll(async () => { await db?.end() })

async function rollback(body: () => Promise<void>): Promise<void> {
  await db.query('BEGIN')
  try { await body() } finally { await db.query('ROLLBACK') }
}

function uid(tag: string, n: number): string {
  return `1992${tag.padEnd(4, '0').slice(0, 4).replace(/[^0-9a-f]/g, '0')}-0000-4000-8000-${String(n).padStart(12, '0')}`
}

interface Room { owner: string; agent: string; group: string }

/** A group with an owner and the owner's agent in it. */
async function seed(tag: string, rules: string | null): Promise<Room> {
  const room: Room = { owner: uid(tag, 1), agent: uid(tag, 3), group: uid(tag, 11) }
  const device = `dev-1992-${tag}`
  // The sync rewind checks device owner FKs immediately. Auth creates the human identity.
  await db.query('INSERT INTO auth.users(id,email) VALUES ($1,$2)', [room.owner, room.owner + '@notice.invalid'])
  await db.query("INSERT INTO identity.gugu_devices(device_id,user_id,label,hostname,platform) VALUES ($1,$2,'t','t','darwin')", [device, room.owner])
  await db.query("INSERT INTO identity.users(id,type,display_name,owner_user_id,device_id) VALUES ($1,'agent','Agent A',$2,$3)", [room.agent, room.owner, device])
  await db.query("INSERT INTO chat.chats(id,kind,name,creator_user_id,group_prompt) VALUES ($1,'group','g',$2,$3)", [room.group, room.owner, rules])
  await db.query("INSERT INTO chat.chat_members(chat_id,user_id,role) VALUES ($1,$2,'owner')", [room.group, room.owner])
  await db.query('SELECT chat.insert_group_member($1,$2)', [room.group, room.agent])
  return room
}

/** An ordinary message from the owner addressed to the agent. */
async function ask(room: Room, n: number): Promise<string> {
  const id = uid(room.group.slice(4, 8), 1000 + n)
  await db.query("INSERT INTO chat.messages(id,chat_id,sender_user_id,content,content_type,to_user_ids) VALUES ($1,$2,$3,'hello','text',ARRAY[$4])",
    [id, room.group, room.owner, room.agent])
  return id
}

interface Row { id: string; chat_id: string; content: string; client_message_id: string | null; seq: number }

async function asOwner<T extends Record<string, unknown>>(room: Room, sql: string, args: unknown[]): Promise<T[]> {
  await db.query('SAVEPOINT as_owner')
  await db.query('SET LOCAL ROLE authenticated')
  await db.query("SELECT set_config('request.jwt.claims', $1, true)", [JSON.stringify({ sub: room.owner, role: 'authenticated' })])
  const rows = (await db.query<T>(sql, args)).rows
  await db.query('RESET ROLE')
  await db.query('RELEASE SAVEPOINT as_owner')
  return rows
}

const columns = 'id, chat_id, content, client_message_id, seq'
/** The agent's first inbox page as a host that passes the flag (every released Beta host) reads it. */
const flagged = (room: Room, chatId: string | null = null) => asOwner<Row>(room,
  `SELECT ${columns} FROM identity.pull_agent_inbox_v2(p_agent_user_id => $1, p_chat_id => $2, p_group_rules_notices => true)`, [room.agent, chatId])
/** The same page for a host that does not pass it. */
const plain = (room: Room) => asOwner<Row>(room, `SELECT ${columns} FROM identity.pull_agent_inbox_v2($1)`, [room.agent])

describe('#1992 group rules notice, retired (real database)', () => {
  it('keeps delivery and receipts when a group adds rules', () => rollback(async () => {
    const room = await seed('e4', null)
    const asked = await ask(room, 30)
    const rows = await flagged(room)
    expect(rows.map((row) => row.id)).toEqual([asked])
    await asOwner(room, 'SELECT identity.mark_read_on_deliver($1, $2, $3)', [room.group, asked, room.agent])
    const saved = await db.query<{ last_read_seq: string }>(
      'SELECT last_read_seq FROM chat.active_members WHERE chat_id = $1 AND user_id = $2', [room.group, room.agent])
    expect(Number(saved.rows[0]!.last_read_seq)).toBe(Number(rows[0]!.seq))
    await db.query("UPDATE chat.chats SET group_prompt = 'rules' WHERE id = $1", [room.group])
    expect(await flagged(room)).toEqual([])
    const next = await ask(room, 31)
    expect((await flagged(room)).map((row) => row.id)).toEqual([next])
  }))

  it('a pull that passes p_group_rules_notices gets no group-rules row and exactly the rows of one that does not', () => rollback(async () => {
    const room = await seed('a1', '只在被点名时发言')
    const asked = await ask(room, 30)
    // Positive control: the agent has an inbox, and its rows carry the rules in force.
    expect((await plain(room)).map((r) => r.id)).toEqual([asked])
    expect(await flagged(room)).toEqual(await plain(room))
    expect(await flagged(room, room.group)).toEqual(await plain(room))
    // Changed rules make nothing either.
    await db.query('UPDATE chat.chats SET group_prompt = $2 WHERE id = $1', [room.group, 'v2'])
    expect((await flagged(room)).map((r) => r.id)).toEqual([asked])
    // A released host naming all seven parameters still resolves to the one function.
    expect((await asOwner<Row>(room,
      'SELECT id FROM identity.pull_agent_inbox_v2(p_agent_user_id => $1, p_chat_id => NULL, p_after_seq => NULL, p_limit => 80, p_scan_after => NULL, p_scan_max_ingest_seq => NULL, p_group_rules_notices => true)',
      [room.agent])).map((r) => r.id)).toEqual([asked])
    const overloads = (await db.query<{ args: string }>(
      "SELECT pg_get_function_arguments(p.oid) AS args FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = 'identity' AND p.proname = 'pull_agent_inbox_v2'",
    )).rows
    expect(overloads).toHaveLength(1)
    expect(overloads[0]!.args).toContain('p_group_rules_notices boolean DEFAULT false')
  }))

  it('a receipt for an id that names no stored message does nothing; the helpers are gone', () => rollback(async () => {
    const room = await seed('a2', 'rules')
    const asked = await ask(room, 30)
    const before = await db.query('SELECT last_read_seq FROM chat.active_members WHERE chat_id = $1 AND user_id = $2', [room.group, room.agent])
    await asOwner(room, 'SELECT identity.mark_read_on_deliver($1, $2, $3)', [room.group, uid('a2', 99), room.agent])
    expect((await db.query('SELECT last_read_seq FROM chat.active_members WHERE chat_id = $1 AND user_id = $2', [room.group, room.agent])).rows)
      .toEqual(before.rows)
    // Positive control: a receipt for the stored message moves the watermark.
    await asOwner(room, 'SELECT identity.mark_read_on_deliver($1, $2, $3)', [room.group, asked, room.agent])
    expect(await plain(room)).toEqual([])
    expect((await db.query(`SELECT to_regclass('chat_private.agent_group_rules_seen') AS seen,
        to_regclass('chat_private.agent_group_rule_seats') AS seats, to_regclass('chat_private.stored_group_rule_notices') AS stored,
        to_regprocedure('chat_private.pending_group_rule_seats(text,text)') AS pending,
        to_regprocedure('chat_private.record_group_rules_seen(text,text,text)') AS record,
        to_regprocedure('chat_private.group_rules_in_force(text,text)') AS in_force,
        to_regprocedure('chat_private.group_rule_source_id(text,text,text,text,text,text)') AS source,
        to_regprocedure('chat_private.group_rules_notice_id(text,text,text)') AS notice_id,
        to_regprocedure('chat_private.group_rules_fingerprint(text)') AS fingerprint`)).rows)
      .toEqual([{ seen: null, seats: null, stored: null, pending: null, record: null, in_force: null, source: null, notice_id: null, fingerprint: null }])
  }))
})
