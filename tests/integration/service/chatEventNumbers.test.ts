import { randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { installReleases } from '../../../scripts/foundation.mjs'
import { rewindLaterReleases } from '../../support/opsRollback'

/**
 * Per-conversation event numbers (20261201141000): each change an open reader must see takes the conversation's next
 * ev at commit, and the message keeps the ev of its latest change. A transaction numbers everything it changed at once
 * (20261225083000): one block a conversation, and of the changed messages the conversation hears the highest number.
 * Messages written before the release have no row and read their seq as their ev.
 */
interface Client {
  connect(): Promise<void>
  end(): Promise<void>
  query<T = Record<string, unknown>>(sql: string, values?: unknown[]): Promise<{ rows: T[] }>
}
const { Client: PgClient } = createRequire(import.meta.url)('pg') as { Client: new (config: { connectionString: string }) => Client }
const url = process.env.GUGU_INTEGRATION_DATABASE_URL ?? process.env.GUGU_DATABASE_URL ?? ''
const clients: Client[] = []
let db: Client
async function connect(): Promise<Client> {
  const c = new PgClient({ connectionString: url })
  await c.connect()
  await c.query("SET statement_timeout='10s'")
  clients.push(c)
  return c
}
beforeAll(async () => {
  const parsed = new URL(url)
  if (!['postgres:', 'postgresql:'].includes(parsed.protocol) || !['localhost', '127.0.0.1', '[::1]'].includes(parsed.hostname)) {
    throw new Error('chatEventNumbers requires disposable loopback PostgreSQL')
  }
  db = await connect()
})
afterAll(async () => { await Promise.all(clients.map(c => c.end())) })

const users: string[] = []
const chats: string[] = []
async function people(n: number): Promise<string[]> {
  const ids = Array.from({ length: n }, () => randomUUID())
  await db.query("INSERT INTO identity.users(id,type,display_name) SELECT id,'human','ev test' FROM unnest($1::text[]) id", [ids])
  users.push(...ids)
  return ids
}
async function group(members: string[]): Promise<string> {
  const id = randomUUID()
  await db.query("INSERT INTO chat.chats(id,kind,name,creator_user_id) VALUES ($1,'group','ev test',$2)", [id, members[0]])
  await db.query("INSERT INTO chat.chat_members(chat_id,user_id,role) SELECT $1,u,CASE WHEN u=$2 THEN 'owner' ELSE 'member' END FROM unnest($3::text[]) u", [id, members[0], members])
  chats.push(id)
  return id
}
async function send(chat: string, sender: string, c: Client = db): Promise<{ id: string; seq: string }> {
  return (await c.query<{ id: string; seq: string }>("INSERT INTO chat.messages(id,chat_id,sender_user_id,content) VALUES ($1,$2,$3,'ev') RETURNING id,seq", [randomUUID(), chat, sender])).rows[0]!
}
async function ev(message: string): Promise<number> {
  return Number((await db.query<{ ev: string }>('SELECT ev FROM chat.messages_view WHERE id=$1', [message])).rows[0]!.ev)
}
async function evs(chat: string): Promise<number[]> {
  return (await db.query<{ ev: string }>('SELECT ev FROM chat.message_events WHERE chat_id=$1 ORDER BY ev', [chat])).rows.map(r => Number(r.ev))
}
async function head(chat: string): Promise<{ next_ev: number; next_head_seq: number } | undefined> {
  const row = (await db.query<{ next_ev: string; next_head_seq: string }>('SELECT next_ev,next_head_seq FROM chat.chat_event_heads WHERE chat_id=$1', [chat])).rows[0]
  return row && { next_ev: Number(row.next_ev), next_head_seq: Number(row.next_head_seq) }
}
/** Make a conversation look as it did before the release: no heads row, no message_events rows. */
async function predate(chat: string): Promise<void> {
  await db.query('DELETE FROM chat.message_events WHERE chat_id=$1', [chat])
  await db.query('DELETE FROM chat.chat_event_heads WHERE chat_id=$1', [chat])
}
async function nextSeq(chat: string): Promise<number> {
  return Number((await db.query<{ n: string }>('SELECT next_message_seq AS n FROM chat.chats WHERE id=$1', [chat])).rows[0]!.n)
}

afterAll(async () => {
  await db.query('DELETE FROM chat.chats WHERE id=ANY($1::text[])', [chats])
  await db.query('DELETE FROM identity.users WHERE id=ANY($1::text[])', [users])
  await db.query('DELETE FROM chat.account_revision_heads WHERE user_id=ANY($1::text[])', [users])
})

describe('chat event numbers', () => {
  it('numbers each visible change of a message, every new number above every earlier seq', async () => {
    const [a, b] = await people(2)
    const chat = await group([a!, b!])
    const m1 = await send(chat, a!), m2 = await send(chat, b!)
    // A fresh conversation: its heads row starts when its members are added (room versions, 20261201143000).
    const base = await ev(m1.id)
    expect(await ev(m2.id)).toBe(base + 1)

    await db.query("INSERT INTO chat.message_reactions(message_id,user_id,emoji) VALUES ($1,$2,'👍')", [m1.id, b])
    expect(await ev(m1.id)).toBe(base + 2)
    await db.query("DELETE FROM chat.message_reactions WHERE message_id=$1", [m1.id])
    expect(await ev(m1.id)).toBe(base + 3)
    await db.query("UPDATE chat.messages SET content='edited', edited_at=now() WHERE id=$1", [m2.id])
    expect(await ev(m2.id)).toBe(base + 4)
    await db.query("INSERT INTO chat.message_deliveries(message_id,device_id,status,delivered_at) VALUES ($1,'dev-1','delivered',now())", [m2.id])
    expect(await ev(m2.id)).toBe(base + 5)
    await db.query("UPDATE chat.message_deliveries SET status='read', read_at=now() WHERE message_id=$1", [m2.id])
    expect(await ev(m2.id)).toBe(base + 6)
    await db.query("UPDATE chat.message_deliveries SET updated_at=now() WHERE message_id=$1", [m2.id])
    expect(await ev(m2.id), 'a receipt touch that changes nothing a reader sees takes no number').toBe(base + 6)
    await db.query("INSERT INTO chat.message_agent_delivery_blocks(message_id,agent_user_id) VALUES ($1,$2)", [m1.id, b])
    expect(await ev(m1.id)).toBe(base + 7)
    await db.query("UPDATE chat.messages SET deleted_at=now() WHERE id=$1", [m1.id])
    expect(await ev(m1.id)).toBe(base + 8)
    await db.query("UPDATE chat.messages SET deleted_at=now() WHERE id=$1", [m2.id])
    expect(await ev(m1.id)).toBe(base + 8)
    expect(Number((await db.query<{ ev: string }>('SELECT ev FROM chat.message_events WHERE message_id=$1', [m2.id])).rows[0]!.ev)).toBe(base + 9)
    expect(await evs(chat)).toEqual([base + 8, base + 9])
    // Two new public messages took the group's head_seq 1 and 2; the row events took 3 to 5 (20261201143000): editing
    // the latest public one (m2, the preview), deleting m1 (any delete, which may move unread and calls), deleting m2.
    expect(await head(chat)).toEqual({ next_ev: base + 10, next_head_seq: 6 })
  })

  /** The numbers the conversation's channel broadcast a message row under. */
  async function told(chat: string): Promise<number[]> {
    return (await db.query<{ ev: string }>("SELECT payload->>'ev' AS ev FROM realtime.messages WHERE topic=$1 AND event='message' ORDER BY (payload->>'ev')::bigint", ['chat:' + chat])).rows.map(r => Number(r.ev))
  }
  async function since(chat: string, reader: string, from: number): Promise<{ ev: number; row: { id: string; sender_user_id: string | null } }[]> {
    const x = await connect()
    await x.query('BEGIN')
    await x.query("SELECT set_config('request.jwt.claims', $1, true)", [JSON.stringify({ sub: reader, role: 'authenticated' })])
    const { rows } = await x.query<{ v: { events: { ev: number; row: { id: string; sender_user_id: string | null } }[] } }>('SELECT chat.events_since($1,$2) AS v', [chat, from])
    await x.query('ROLLBACK')
    return rows[0]!.v.events
  }

  it('numbers what an account erasure changed as one block and tells each conversation once', async () => {
    const [owner, reader] = await people(2)
    const agent = randomUUID()
    await db.query("INSERT INTO identity.users(id,type,display_name,owner_user_id) VALUES ($1,'agent','ev agent',$2)", [agent, owner])
    users.push(agent)
    const rooms = [await group([reader!, owner!, agent]), await group([reader!, owner!, agent])]
    for (const chat of rooms) for (let i = 0; i < 30; i++) await db.query("INSERT INTO chat.messages(id,chat_id,sender_user_id,content,to_user_ids) VALUES ($1,$2,$3,'ev','{}')", [randomUUID(), chat, agent])
    const before = await Promise.all(rooms.map(async chat => ({ ev: (await head(chat))!.next_ev, told: (await told(chat)).length })))
    await db.query('SELECT identity.erase_human_account($1)', [owner])
    for (const [i, chat] of rooms.entries()) {
      const first = before[i]!.ev
      expect((await evs(chat)).filter(n => n >= first), 'thirty changed messages take thirty numbers in a row')
        .toEqual(Array.from({ length: 30 }, (_, n) => first + n))
      expect((await told(chat)).slice(before[i]!.told), 'one broadcast, at the highest number').toEqual([first + 29])
      // A client that sees the numbers jump reads the rest.
      const got = await since(chat, reader!, first - 1)
      expect(got.map(e => e.ev)).toEqual(Array.from({ length: 30 }, (_, n) => first + n))
      expect(got.every(e => e.row.sender_user_id === null)).toBe(true)
    }
  })

  it('tells each new message of a transaction, and the changed ones once', async () => {
    const [a, b] = await people(2)
    const chat = await group([a!, b!])
    const old = [await send(chat, a!), await send(chat, a!), await send(chat, a!)]
    const start = (await head(chat))!.next_ev, heard = (await told(chat)).length
    const x = await connect()
    await x.query('BEGIN')
    await x.query("UPDATE chat.messages SET content='edited', edited_at=now() WHERE id=ANY($1)", [old.map(m => m.id)])
    const fresh = [await send(chat, b!, x), await send(chat, b!, x)]
    await x.query('COMMIT')
    expect((await told(chat)).slice(heard)).toEqual([await ev(old[2]!.id), ...await Promise.all(fresh.map(m => ev(m.id)))])
    expect((await head(chat))!.next_ev).toBe(start + 5)
  })

  it('installs while a transaction is open, and leaves none of its messages without a number', async () => {
    const [a, b] = await people(2)
    const chat = await group([a!, b!])
    const edited = await send(chat, a!), reacted = await send(chat, a!)
    const installer = async (sql: string) => {
      const result = await db.query(sql) as unknown as { rows: Record<string, unknown>[] } | { rows: Record<string, unknown>[] }[]
      return (Array.isArray(result) ? result.at(-1)! : result).rows
    }
    await rewindLaterReleases(db, { through: 'rollback-number-changes-together.sql', execution: 'standalone' })
    const x = await connect()
    try {
      // Written by the functions from before the release, committed after it.
      await x.query('BEGIN')
      const fresh = await send(chat, b!, x)
      await x.query("UPDATE chat.messages SET content='edited', edited_at=now() WHERE id=$1", [edited.id])
      await x.query("INSERT INTO chat.message_reactions(message_id,user_id,emoji) VALUES ($1,$2,'👍')", [reacted.id, b])
      const start = (await head(chat))!.next_ev, heard = (await told(chat)).length
      // A lock on any table x has written would wait here until lock_timeout. Up to this release only: a later one may
      // have to wait for x (20261225094500 alters the commands table, which every send holds).
      const reached = new Error('past the release under test')
      await installReleases(installer, { onRelease: version => { if (version > '20261225083000_number_changes_together') throw reached } })
        .catch(error => { if (error !== reached) throw error })
      await x.query('COMMIT')
      const numbers = [await ev(edited.id), await ev(reacted.id), await ev(fresh.id)]
      expect(numbers, 'one block, in seq order').toEqual([start, start + 1, start + 2])
      expect((await told(chat)).slice(heard), 'the new message, and the changed ones once').toEqual([start + 1, start + 2])
    } finally {
      await x.query('ROLLBACK')
      await db.query('ROLLBACK')
      await installReleases(installer)
    }
  })

  it('asks for the numbering once however many messages a transaction changed', async () => {
    const [a, b] = await people(2)
    const chat = await group([a!, b!])
    for (let i = 0; i < 5; i++) await send(chat, a!)
    const x = await connect()
    await x.query('BEGIN')
    await x.query("SET LOCAL track_functions = 'all'")
    await x.query('UPDATE chat.messages SET deleted_at=now() WHERE chat_id=$1', [chat])
    await x.query('SET CONSTRAINTS ALL IMMEDIATE')
    const { rows } = await x.query("SELECT calls::int AS calls FROM pg_stat_xact_user_functions WHERE funcid='chat.number_messages(text[])'::regprocedure")
    await x.query('COMMIT')
    expect(rows).toEqual([{ calls: 1 }])
  })

  it('takes no number for one member hiding a message for themselves', async () => {
    const [a, b] = await people(2)
    const chat = await group([a!, b!])
    const m = await send(chat, a!)
    const before = await ev(m.id)
    await db.query('UPDATE chat.messages SET deleted_for_user_ids=jsonb_build_array($2::text) WHERE id=$1', [m.id, b])
    expect(await ev(m.id)).toBe(before)
    expect((await head(chat))!.next_ev).toBe(before + 1)
  })

  it('reads a message from before the release as ev = seq and numbers its first change after every earlier seq', async () => {
    const [a, b] = await people(2)
    const chat = await group([a!, b!])
    const old1 = await send(chat, a!), old2 = await send(chat, b!)
    await predate(chat)
    expect(await ev(old1.id)).toBe(Number(old1.seq))
    expect(await ev(old2.id)).toBe(Number(old2.seq))
    await db.query("INSERT INTO chat.message_reactions(message_id,user_id,emoji) VALUES ($1,$2,'👍')", [old1.id, b])
    expect(await ev(old1.id)).toBe(await nextSeq(chat))
    expect(await ev(old1.id)).toBeGreaterThan(Number(old2.seq))
    const fresh = await send(chat, a!)
    expect(await ev(fresh.id)).toBeGreaterThan(await ev(old1.id))
  })

  it('initializes a never-used conversation once when two transactions take its first numbers together', async () => {
    // Today every event of a conversation also takes its members' journal locks, which already serializes them;
    // the heads row must stay correct without that, so race the allocation itself.
    for (let round = 0; round < 10; round++) {
      const [a, b] = await people(2)
      const chat = await group([a!, b!])
      await send(chat, a!)
      await predate(chat)
      const start = await nextSeq(chat)
      const x = await connect(), y = await connect()
      await x.query('BEGIN'); await y.query('BEGIN')
      const first = x.query<{ ev: string }>('SELECT chat.take_ev($1, 1) AS ev', [chat])
      const second = y.query<{ ev: string }>('SELECT chat.take_ev($1, 1) AS ev', [chat])
      const got = (await Promise.all([first.then(async r => { await x.query('COMMIT'); return r }), second.then(async r => { await y.query('COMMIT'); return r })]))
        .map(r => Number(r.rows[0]!.ev)).sort((p, q) => p - q)
      for (const c of [x, y]) { await c.end(); clients.splice(clients.indexOf(c), 1) }
      expect(got[0]).toBe(start)
      expect(got[1]).toBe(start + 1)
      expect((await db.query('SELECT count(*)::int AS n FROM chat.chat_event_heads WHERE chat_id=$1', [chat])).rows[0]).toEqual({ n: 1 })
      expect((await head(chat))!.next_ev).toBe(start + 2)
    }
  })

  it('takes the number at commit, not at the statement', async () => {
    const [a, b] = await people(2)
    const chat = await group([a!, b!])
    const m = await send(chat, a!)
    const before = await ev(m.id)
    const x = await connect()
    await x.query('BEGIN')
    await x.query("INSERT INTO chat.message_reactions(message_id,user_id,emoji) VALUES ($1,$2,'👍')", [m.id, b])
    expect(Number((await x.query<{ ev: string }>('SELECT ev FROM chat.message_events WHERE message_id=$1', [m.id])).rows[0]!.ev)).toBe(before)
    // Until it commits, the transaction does not hold the heads row: another one can lock it without waiting.
    await db.query('BEGIN')
    expect((await db.query('SELECT chat_id FROM chat.chat_event_heads WHERE chat_id=$1 FOR UPDATE NOWAIT', [chat])).rows).toEqual([{ chat_id: chat }])
    await db.query('ROLLBACK')
    await x.query('COMMIT')
    expect(await ev(m.id)).toBe(before + 1)
  })

  it('takes one number per message per transaction; with constraints IMMEDIATE, numbers as each statement ends', async () => {
    const [a, b, c] = await people(3)
    const chat = await group([a!, b!, c!])
    const x = await connect()
    await x.query('BEGIN')
    const m = await send(chat, a!, x), other = await send(chat, a!, x)
    await x.query("INSERT INTO chat.message_reactions(message_id,user_id,emoji) VALUES ($1,$2,'👍'),($1,$3,'👍')", [m.id, b, c])
    await x.query("INSERT INTO chat.message_deliveries(message_id,device_id,status,delivered_at) VALUES ($1,'dev-1','delivered',now())", [m.id])
    await x.query("UPDATE chat.messages SET content='edited', edited_at=now() WHERE id=$1", [m.id])
    await x.query('COMMIT')
    const first = await ev(m.id)
    expect(await ev(other.id)).toBe(first + 1)
    expect(await head(chat)).toMatchObject({ next_ev: first + 2 })

    await x.query('BEGIN')
    await x.query('SET CONSTRAINTS ALL IMMEDIATE')
    await x.query("INSERT INTO chat.message_reactions(message_id,user_id,emoji) VALUES ($1,$2,'❤️')", [m.id, b])
    const afterFirst = Number((await x.query<{ ev: string }>('SELECT ev FROM chat.message_events WHERE message_id=$1', [m.id])).rows[0]!.ev)
    await x.query("INSERT INTO chat.message_reactions(message_id,user_id,emoji) VALUES ($1,$2,'❤️')", [m.id, c])
    await x.query('COMMIT')
    // IMMEDIATE is for releases and rollbacks, not for any request. There the trigger kept from before the release runs ahead
    // of the one that marks, so the first change of a message takes two numbers (both told); later ones take one.
    expect(afterFirst).toBe(first + 3)
    expect(await ev(m.id), 'a change after the statement that numbered the message takes its own number').toBe(first + 4)
  })

  it('answers ev NULL for a message its own uncommitted transaction wrote, and the committed number afterwards', async () => {
    const [a, b] = await people(2)
    const chat = await group([a!, b!])
    const old = await send(chat, a!)
    const x = await connect()
    await x.query('BEGIN')
    const fresh = await send(chat, b!, x)
    expect((await x.query('SELECT ev FROM chat.messages_view WHERE id=$1', [fresh.id])).rows).toEqual([{ ev: null }])
    await x.query("INSERT INTO chat.message_reactions(message_id,user_id,emoji) VALUES ($1,$2,'👍')", [old.id, b])
    expect(Number((await x.query<{ ev: string }>('SELECT ev FROM chat.messages_view WHERE id=$1', [old.id])).rows[0]!.ev),
      'a change to an existing message still reads its previous, committed ev').toBe(await ev(old.id))
    const oldBefore = await ev(old.id)
    await x.query('COMMIT')
    expect([await ev(old.id), await ev(fresh.id)].sort((p, q) => p - q)).toEqual([oldBefore + 1, oldBefore + 2])
  })

  it('locks every conversation a transaction numbers in one order, so opposite orders do not deadlock', async () => {
    const [a, b] = await people(2)
    const one = await group([a!, b!]), two = await group([a!, b!])
    const m1 = await send(one, a!), m2 = await send(two, a!)
    const pid = async (c: Client) => (await c.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0]!.pid
    const waiting = async (p: number) => {
      const deadline = Date.now() + 5000
      while (Date.now() < deadline) {
        if ((await db.query<{ n: number }>('SELECT cardinality(pg_blocking_pids($1)) AS n', [p])).rows[0]!.n > 0) return
        await new Promise(resolve => setTimeout(resolve, 10))
      }
      throw new Error('RIG-FAIL: the second transaction never waited')
    }
    // Control: allocating directly in opposite orders is a real deadlock, so this rig can see one.
    {
      const x = await connect(), y = await connect()
      await x.query('BEGIN'); await y.query('BEGIN')
      await x.query('SELECT chat.take_ev($1, 1)', [one]); await y.query('SELECT chat.take_ev($1, 1)', [two])
      const px = await pid(x)
      const first = x.query('SELECT chat.take_ev($1, 1)', [two]).then(() => null, (e: { code?: string }) => e.code)
      await waiting(px)
      const second = await y.query('SELECT chat.take_ev($1, 1)', [one]).then(() => null, (e: { code?: string }) => e.code)
      const codes = [await first, second]
      await x.query('ROLLBACK'); await y.query('ROLLBACK')
      expect(codes.sort()).toEqual(['40P01', null].sort())
    }
    // The product path: both conversations were noted at statement time, so the first allocation locks both in order.
    const start1 = (await head(one))!.next_ev, start2 = (await head(two))!.next_ev
    for (let round = 0; round < 10; round++) {
      const x = await connect(), y = await connect()
      await x.query('BEGIN'); await y.query('BEGIN')
      for (const [c, chats] of [[x, [one, two]], [y, [two, one]]] as const) for (const chat of chats) await c.query('SELECT chat.note_ev_chat($1)', [chat])
      await x.query('SELECT chat.number_messages(ARRAY[$1])', [m2.id])
      const py = await pid(y)
      const late = y.query('SELECT chat.number_messages(ARRAY[$1])', [m1.id]).then(() => null, (e: { code?: string }) => e.code)
      await waiting(py)
      expect(await x.query('SELECT chat.number_messages(ARRAY[$1])', [m1.id]).then(() => null, (e: { code?: string }) => e.code)).toBeNull()
      await x.query('COMMIT')
      expect(await late).toBeNull()
      expect(await y.query('SELECT chat.number_messages(ARRAY[$1])', [m2.id]).then(() => null, (e: { code?: string }) => e.code)).toBeNull()
      await y.query('COMMIT')
      for (const c of [x, y]) { await c.end(); clients.splice(clients.indexOf(c), 1) }
    }
    expect([(await head(one))!.next_ev - start1, (await head(two))!.next_ev - start2], 'two numbers per conversation per round').toEqual([20, 20])
  })

  it('locks a conversation first seen after an earlier pass (constraints set IMMEDIATE) in a later pass', async () => {
    const [a, b] = await people(2)
    const one = await group([a!, b!]), two = await group([a!, b!])
    const m1 = await send(one, a!), m2 = await send(two, a!)
    const before = [await ev(m1.id), await ev(m2.id)]
    const x = await connect()
    await x.query('BEGIN')
    try {
      await x.query('SET CONSTRAINTS ALL IMMEDIATE')
      await x.query("INSERT INTO chat.message_reactions(message_id,user_id,emoji) VALUES ($1,$2,'👍')", [m1.id, b])
      await x.query("INSERT INTO chat.message_reactions(message_id,user_id,emoji) VALUES ($1,$2,'👍')", [m2.id, b])
      await x.query('COMMIT')
    } catch (error) { await x.query('ROLLBACK'); throw error }
    // Two numbers each: see the IMMEDIATE case above.
    expect([await ev(m1.id), await ev(m2.id)]).toEqual([before[0]! + 2, before[1]! + 2])
  })

  it('numbers every message showing a blob whose file state changed', async () => {
    const [a, b] = await people(2)
    const chat = await group([a!, b!])
    const { rows } = await db.query<{ id: string; blob: string }>(`
      WITH o AS (
        INSERT INTO storage.objects (bucket_id, name, metadata)
        VALUES ('chat-media', $1 || '/' || gen_random_uuid() || '-card.bin', '{"size":409,"mimetype":"application/octet-stream"}')
        RETURNING name), bl AS (
        SELECT gen_random_uuid()::text AS message, chat.file_blob_for_object('chat-media', o.name) AS blob FROM o), u AS (
        INSERT INTO chat.file_blob_uploads (staging_key, uploader, blob_id, message_id)
        SELECT 'staging/' || $1 || '/' || gen_random_uuid(), $1, bl.blob, bl.message FROM bl RETURNING message_id, blob_id)
      INSERT INTO chat.messages (id, chat_id, sender_user_id, content, content_type, is_whisper, to_user_ids, file_blob_id)
      SELECT u.message_id, $2, $1, chat.attachment_envelope('card.bin', 409, 'application/octet-stream'), 'attachment', true, ARRAY[$3], u.blob_id
        FROM u
      RETURNING id, file_blob_id::text AS blob`, [a, chat, b])
    const card = rows[0]!
    const before = await ev(card.id)
    await db.query('SELECT chat.file_pending_changed($1::uuid)', [card.blob])
    expect(await ev(card.id)).toBe(before + 1)
  })

  it('writes the same number of event rows for a message whatever the size of the group (2 and 100 members)', async () => {
    const small = await group(await people(2)), large = await group(await people(100))
    const count = async () => Number((await db.query<{ n: string }>(
      'SELECT (SELECT count(*) FROM chat.message_events WHERE chat_id=ANY($1)) + (SELECT count(*) FROM chat.chat_event_heads WHERE chat_id=ANY($1)) AS n',
      [[small, large]])).rows[0]!.n)
    const senders = (await db.query<{ chat_id: string; user_id: string }>("SELECT chat_id,user_id FROM chat.chat_members WHERE chat_id=ANY($1) AND role='owner'", [[small, large]])).rows
    const sender = (chat: string) => senders.find(s => s.chat_id === chat)!.user_id
    await send(small, sender(small)); await send(large, sender(large))
    const before = await count()
    await send(small, sender(small))
    const afterSmall = await count()
    await send(large, sender(large))
    expect(await count() - afterSmall).toBe(afterSmall - before)
  })
})
