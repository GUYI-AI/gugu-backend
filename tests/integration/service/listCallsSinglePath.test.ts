import { randomUUID } from 'node:crypto'
import { Client } from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

/**
 * The list's unread calls come only from stored rows (20261203210000_list_calls_single_path).
 * The reference below is the message scan the read used to fall back to; after every write each seat's stored answer
 * must equal it.
 */
const url = process.env.GUGU_INTEGRATION_DATABASE_URL ?? process.env.GUGU_DATABASE_URL ?? ''
let db: Client
beforeAll(async () => {
  const parsed = new URL(url)
  if (!['postgres:', 'postgresql:'].includes(parsed.protocol) || !['localhost', '127.0.0.1', '[::1]'].includes(parsed.hostname)) {
    throw new Error('listCallsSinglePath requires disposable loopback PostgreSQL')
  }
  db = new Client({ connectionString: url })
  await db.connect()
  await db.query("SET statement_timeout='20s'")
})
const users: string[] = [], chats: string[] = []
afterAll(async () => {
  await db.query('DELETE FROM chat.chats WHERE id=ANY($1::text[])', [chats])
  await db.query('DELETE FROM auth.users WHERE id::text=ANY($1::text[])', [users])
  await db.query('DELETE FROM identity.users WHERE id=ANY($1::text[])', [users])
  await db.query('DELETE FROM chat.account_revision_heads WHERE user_id=ANY($1::text[])', [users])
  await db.end()
})

async function people(n: number): Promise<string[]> {
  const ids = Array.from({ length: n }, () => randomUUID())
  await db.query("INSERT INTO auth.users(id,email) SELECT id::uuid, id || '@list-calls.invalid' FROM unnest($1::text[]) id", [ids])
  await db.query("INSERT INTO identity.users(id,type,display_name) SELECT id,'human','list calls test' FROM unnest($1::text[]) id ON CONFLICT (id) DO NOTHING", [ids])
  users.push(...ids)
  return ids
}
async function group(members: string[]): Promise<string> {
  const id = randomUUID()
  await db.query("INSERT INTO chat.chats(id,kind,name,creator_user_id,max_members) VALUES ($1,'group','list calls test',$2,100)", [id, members[0]])
  await db.query("INSERT INTO chat.chat_members(chat_id,user_id,role) SELECT $1,u,CASE WHEN u=$2 THEN 'owner' ELSE 'member' END FROM unnest($3::text[]) u", [id, members[0], members])
  chats.push(id)
  return id
}
/** One transaction as `as`. */
async function act(as: string, sql: string, values: unknown[]): Promise<void> {
  await db.query('BEGIN')
  try {
    await db.query("SELECT set_config('request.jwt.claims',$1,true)", [JSON.stringify({ sub: as, role: 'authenticated' })])
    await db.query(sql, values)
    await db.query('COMMIT')
  } catch (error) { await db.query('ROLLBACK'); throw error }
}
type SendOpts = { to?: string[]; whisper?: boolean; thread?: string; group?: { id: string; size: number } }
async function send(chat: string, from: string, opts: SendOpts = {}): Promise<string> {
  const id = randomUUID()
  await act(from, `INSERT INTO chat.messages(id,chat_id,sender_user_id,content,to_user_ids,is_whisper,thread_root_id,send_group_id,send_group_size)
    VALUES ($1,$2,$3,'calls',$4,$5,$6,$7,$8)`,
    [id, chat, from, opts.to ?? [], opts.whisper ?? false, opts.thread ?? null, opts.group?.id ?? null, opts.group?.size ?? null])
  return id
}

type Facts = { calls: string; latest_seq: string | null; first_call_seq: string | null; latest_call_seq: string | null }
/** What the read answers now, for every seat of the conversation. */
async function stored(chat: string): Promise<Record<string, Facts>> {
  const rows: (Facts & { user_id: string })[] = (await db.query(`SELECT m.user_id, f.* FROM chat.chat_members m
    CROSS JOIN LATERAL chat_private.unread_call_facts(m.chat_id, m.user_id, m.last_read_seq) f WHERE m.chat_id=$1`, [chat])).rows
  return Object.fromEntries(rows.map(({ user_id, ...f }) => [user_id, f]))
}
/**
 * The answer recomputed from the messages. Personal calls count per message, as the fallback scan did. An @everyone
 * send counts once while any of its countable files lies after the read position, unless every file is deleted for the
 * reader; it points at its first file (first call) and its last file (latest). That is the fallback scan's answer
 * except where a read position falls inside a multi-file send (the scan pointed at the first unread file).
 */
async function scanned(chat: string): Promise<Record<string, Facts>> {
  const visible = `m.thread_root_id IS NULL AND m.deleted_at IS NULL
         AND NOT chat.is_pending_delivery(m.id, m.content_type, m.sender_user_id, m.client_message_id)`
  const rows: (Facts & { user_id: string })[] = (await db.query(`SELECT s.user_id,
      COALESCE(p.calls, 0) + COALESCE(e.calls, 0) AS calls, GREATEST(p.latest_seq, e.latest_seq) AS latest_seq,
      LEAST(p.first_call_seq, e.first_seq) AS first_call_seq, GREATEST(p.latest_call_seq, e.latest_seq) AS latest_call_seq
    FROM chat.chat_members s
    CROSS JOIN LATERAL (
      SELECT count(DISTINCT COALESCE(m.send_group_id::text, m.id)) AS calls, max(m.seq) AS latest_seq,
             min(m.seq) FILTER (WHERE c.reason <> 'peer') AS first_call_seq, max(m.seq) FILTER (WHERE c.reason <> 'peer') AS latest_call_seq
        FROM chat.message_calls c JOIN chat.messages m ON m.id = c.message_id
       WHERE c.chat_id = s.chat_id AND c.user_id = s.user_id AND c.seq > s.last_read_seq AND ${visible}
         AND NOT (m.deleted_for_user_ids @> jsonb_build_array(s.user_id)) AND m.sender_user_id IS DISTINCT FROM s.user_id
         AND chat.whisper_visible_to(m.is_whisper, m.sender_user_id, m.to_user_ids, s.user_id)
         AND (m.is_whisper OR NOT '*' = ANY (m.to_user_ids))) p
    CROSS JOIN LATERAL (
      SELECT count(*) AS calls, min(u.first_seq) AS first_seq, max(u.last_seq) AS latest_seq FROM (
        SELECT min(m.seq) AS first_seq, max(m.seq) AS last_seq, (array_agg(m.sender_user_id ORDER BY m.seq))[1] AS sender,
               bool_and(m.deleted_for_user_ids @> jsonb_build_array(s.user_id)) AS hidden
          FROM chat.message_calls c JOIN chat.messages m ON m.id = c.message_id
         WHERE c.chat_id = s.chat_id AND c.user_id = '*' AND NOT m.is_whisper AND ${visible}
         GROUP BY COALESCE(m.send_group_id::text, m.id)) u
       WHERE u.last_seq > s.last_read_seq AND NOT u.hidden AND u.sender IS DISTINCT FROM s.user_id) e
    WHERE s.chat_id=$1`, [chat])).rows
  return Object.fromEntries(rows.map(({ user_id, ...f }) => [user_id, f]))
}

describe('list unread calls read only stored rows', () => {
  it('equal the message scan after every write, across all the shapes that used to fall back', async () => {
    let seed = 20261203
    const random = (n: number) => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed % n }
    for (let round = 0; round < 3; round++) {
      const members = await people(4)
      const chat = await group(members)
      const sent: string[] = []
      for (let step = 0; step < 60; step++) {
        const from = members[random(4)]!
        const others = members.filter(m => m !== from)
        const kind = random(10)
        if (kind <= 1) sent.push(await send(chat, from, { to: ['*'] }))
        else if (kind === 2) sent.push(await send(chat, from, { to: [others[random(3)]!] }))
        else if (kind === 3) sent.push(await send(chat, from, { to: [others[0]!, others[1]!], whisper: random(2) === 0 }))
        else if (kind === 4) {
          // A multi-file send: every file carries the send's addressing.
          const to = random(2) === 0 ? ['*'] : [others[random(3)]!]
          const size = 2 + random(2), groupId = randomUUID()
          for (let i = 0; i < size; i++) sent.push(await send(chat, from, { to, group: { id: groupId, size } }))
        } else if (kind === 5 && sent.length) {
          const root = sent[random(sent.length)]!
          await send(chat, from, { to: ['*'], thread: root })
        } else if (kind === 6 && sent.length) {
          // Deleted for everyone by its sender.
          const id = sent[random(sent.length)]!
          await db.query('UPDATE chat.messages SET deleted_at=now() WHERE id=$1 AND deleted_at IS NULL', [id])
        } else if (kind === 7 && sent.length) {
          // Deleted for one reader only.
          const id = sent[random(sent.length)]!, who = members[random(4)]!
          await db.query(`UPDATE chat.messages SET deleted_for_user_ids = deleted_for_user_ids || jsonb_build_array($2::text)
            WHERE id=$1 AND sender_user_id <> $2 AND NOT deleted_for_user_ids @> jsonb_build_array($2::text)`, [id, who])
        } else {
          // A read: usually forward, sometimes part-way, sometimes back.
          const who = members[random(4)]!
          const [{ top }] = (await db.query('SELECT COALESCE(max(seq),0) AS top FROM chat.messages WHERE chat_id=$1', [chat])).rows as [{ top: string }]
          await act(who, 'UPDATE chat.chat_members SET last_read_seq=$3 WHERE chat_id=$1 AND user_id=$2', [chat, who, random(Number(top) + 1)])
        }
        expect(await stored(chat), `round ${round} step ${step}`).toEqual(await scanned(chat))
      }
    }
  })

  it('keeps a seat\'s row at its read position while the seat is not live, so the read never meets a stale row', async () => {
    const [a, b] = await people(2)
    const chat = await group([a!, b!])
    await send(chat, a!, { to: [b!] }); await send(chat, a!, { to: [b!] }); await send(chat, a!, { to: ['*'] })
    await db.query('UPDATE identity.member_liveness SET in_groups=false WHERE user_id=$1', [b])
    await db.query('UPDATE chat.chat_members SET last_read_seq=1 WHERE chat_id=$1 AND user_id=$2', [chat, b])
    await db.query('UPDATE identity.member_liveness SET in_groups=true WHERE user_id=$1', [b])
    expect((await db.query('SELECT read_seq FROM chat_private.personal_list_calls WHERE chat_id=$1 AND user_id=$2', [chat, b])).rows).toEqual([{ read_seq: '1' }])
    expect(await stored(chat)).toEqual(await scanned(chat))
    // A read position moved back over calls the seat had read creates the row that counts them.
    const [c] = await people(1)
    await db.query("INSERT INTO chat.chat_members(chat_id,user_id,role,last_read_seq) VALUES ($1,$2,'member',3)", [chat, c])
    await send(chat, a!, { to: [c!] })
    await db.query('UPDATE chat.chat_members SET last_read_seq=4 WHERE chat_id=$1 AND user_id=$2', [chat, c])
    await db.query('DELETE FROM chat_private.personal_list_calls WHERE chat_id=$1 AND user_id=$2', [chat, c])
    await db.query('UPDATE chat.chat_members SET last_read_seq=0 WHERE chat_id=$1 AND user_id=$2', [chat, c])
    expect(await stored(chat)).toEqual(await scanned(chat))
  })

  it('raises, rather than answering from elsewhere, when a stored row is not at its seat\'s read position', async () => {
    const [a, b] = await people(2)
    const chat = await group([a!, b!])
    await send(chat, a!, { to: [b!] })
    await db.query('BEGIN')
    try {
      await db.query("SET LOCAL session_replication_role = replica") // the row is moved by hand, past its writers
      await db.query('UPDATE chat_private.personal_list_calls SET read_seq=read_seq+5 WHERE chat_id=$1 AND user_id=$2', [chat, b])
      await expect(db.query('SELECT * FROM chat_private.unread_call_facts($1,$2,0)', [chat, b])).rejects.toThrow(/personal_list_calls of .* is at read position/)
    } finally { await db.query('ROLLBACK') }
  })

  it('one row per @everyone send: a multi-file send is one position at its last file, a removed one leaves and the rest renumber', async () => {
    const [a, b, c] = await people(3)
    const chat = await group([a!, b!, c!])
    const first = await send(chat, a!, { to: ['*'] })
    const groupId = randomUUID()
    await send(chat, b!, { to: ['*'], group: { id: groupId, size: 2 } }); await send(chat, b!, { to: ['*'], group: { id: groupId, size: 2 } })
    await send(chat, a!, { to: ['*'] })
    const positions = async () => (await db.query('SELECT seq,first_seq,sender_id,ordinal,sender_ordinal FROM chat_private.everyone_call_positions WHERE chat_id=$1 ORDER BY seq', [chat])).rows
    expect(await positions()).toEqual([
      { seq: '1', first_seq: '1', sender_id: a, ordinal: '1', sender_ordinal: '1' },
      { seq: '3', first_seq: '2', sender_id: b, ordinal: '2', sender_ordinal: '1' },
      { seq: '4', first_seq: '4', sender_id: a, ordinal: '3', sender_ordinal: '2' },
    ])
    await db.query('UPDATE chat.messages SET deleted_at=now() WHERE id=$1', [first])
    expect(await positions()).toEqual([
      { seq: '3', first_seq: '2', sender_id: b, ordinal: '1', sender_ordinal: '1' },
      { seq: '4', first_seq: '4', sender_id: a, ordinal: '2', sender_ordinal: '1' },
    ])
    expect(await stored(chat)).toEqual(await scanned(chat))
  })
})
