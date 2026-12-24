import { randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

/**
 * List-row events carry their value (20261212200512; contract ROW-VALUE-CONTRACT v3): each value is the same as what
 * my_list reads right after it, for the person it went to, at the same version.
 * - head channel `row`: `line` = the shared keys of that line's my_list row, at the event's head_seq; none with `seq`.
 * - user channel `row` (direct conversation, whisper, my hide) and `list joined`: my whole my_list row, and list_v.
 * - `self` and every `list` carry list_v; at most 10 whole rows per flush, the rest say read: true.
 * - archive_group_as / archive_topic_as / remove_group_member_as return the seat's list_v; a restore lists the line again.
 */
interface Client {
  connect(): Promise<void>
  end(): Promise<void>
  query<T = Record<string, unknown>>(sql: string, values?: unknown[]): Promise<{ rows: T[] }>
}
const { Client: PgClient } = createRequire(import.meta.url)('pg') as { Client: new (config: { connectionString: string }) => Client }
const url = process.env.GUGU_INTEGRATION_DATABASE_URL ?? process.env.GUGU_DATABASE_URL ?? ''
let db: Client
beforeAll(async () => {
  const parsed = new URL(url)
  if (!['postgres:', 'postgresql:'].includes(parsed.protocol) || !['localhost', '127.0.0.1', '[::1]'].includes(parsed.hostname)) {
    throw new Error('rowValuesInEvents requires disposable loopback PostgreSQL')
  }
  db = new PgClient({ connectionString: url })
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

type Json = Record<string, any>
type Sent = { topic: string; event: string; payload: Json }
const SHARED = ['id', 'kind', 'status', 'public_id', 'name', 'avatar_url', 'created_at', 'source_chat_id', 'next_message_seq',
  'pinned_message_id', 'latest_seq', 'head_seq', 'preview']

async function people(n: number): Promise<string[]> {
  const ids = Array.from({ length: n }, () => randomUUID())
  await db.query("INSERT INTO auth.users(id,email) SELECT id::uuid, id || '@row-values.invalid' FROM unnest($1::text[]) id", [ids])
  await db.query("INSERT INTO identity.users(id,type,display_name) SELECT id,'human','row values' FROM unnest($1::text[]) id ON CONFLICT (id) DO NOTHING", [ids])
  users.push(...ids)
  return ids
}
async function chat(kind: 'group' | 'dm', members: string[]): Promise<string> {
  const id = randomUUID()
  await db.query("INSERT INTO chat.chats(id,kind,name,creator_user_id,max_members) VALUES ($1,$2,'row values',$3,100)", [id, kind, members[0]])
  if (kind === 'dm') {
    await db.query("INSERT INTO identity.friendships(user_a_id,user_b_id) VALUES (LEAST($1::text,$2::text),GREATEST($1::text,$2::text)) ON CONFLICT DO NOTHING", [members[0], members[1]])
  }
  await db.query("INSERT INTO chat.chat_members(chat_id,user_id,role) SELECT $1,u,CASE WHEN u=$2 THEN 'owner' ELSE 'member' END FROM unnest($3::text[]) u", [id, members[0], members])
  if (kind === 'dm') await db.query('UPDATE chat.chat_members SET inbox_published_at=now() WHERE chat_id=$1', [id])
  chats.push(id)
  return id
}
/** Run one transaction as `as` (after the `first` statements, same transaction); return its result rows and the
 * channel events it sent. */
async function act(as: string, sql: string, values: unknown[] = [], first: [string, unknown[]][] = []): Promise<{ rows: Json[]; sent: Sent[] }> {
  const before = (await db.query<{ t: string }>('SELECT clock_timestamp()::text AS t')).rows[0]!.t
  await db.query('BEGIN')
  let rows: Json[]
  try {
    await db.query("SELECT set_config('request.jwt.claims',$1,true)", [JSON.stringify({ sub: as, role: 'authenticated' })])
    for (const [statement, args] of first) await db.query(statement, args)
    rows = (await db.query<Json>(sql, values)).rows
    await db.query('COMMIT')
  } catch (error) { await db.query('ROLLBACK'); throw error }
  const sent = (await db.query<Sent>(`SELECT topic,event,payload FROM realtime.messages
    WHERE inserted_at >= $1::timestamptz AND topic LIKE ANY($2) ORDER BY inserted_at`,
    [before, chats.map(c => `chat:${c}%`).concat(users.map(u => `user:${u}`))])).rows
  return { rows, sent }
}
/** my_list as `user` through the client role (rolled back). */
async function myList(user: string, ids: string[] | null): Promise<{ rows: Json[]; people: Json[] }> {
  await db.query('BEGIN')
  try {
    await db.query("SELECT set_config('request.jwt.claims',$1,true)", [JSON.stringify({ sub: user, role: 'authenticated' })])
    await db.query('SET LOCAL ROLE authenticated')
    return (await db.query<{ a: { rows: Json[]; people: Json[] } }>('SELECT chat.my_list($1::text[]) AS a', [ids])).rows[0]!.a
  } finally { await db.query('ROLLBACK') }
}
async function message(c: string, from: string, opts: { content?: string; to?: string[]; whisper?: boolean } = {}): Promise<string> {
  const id = randomUUID()
  await act(from, 'INSERT INTO chat.messages(id,chat_id,sender_user_id,content,to_user_ids,is_whisper) VALUES ($1,$2,$3,$4,$5,$6)',
    [id, c, from, opts.content ?? 'row values', opts.to ?? null, opts.whisper ?? false])
  return id
}
const shared = (row: Json) => Object.fromEntries(SHARED.filter(k => k in row).map(k => [k, row[k]]))
const one = (sent: Sent[], topic: string, event: string) => {
  const found = sent.filter(e => e.topic === topic && e.event === event)
  expect(found, `${event} on ${topic}`).toHaveLength(1)
  return found[0]!.payload
}
/** A user-channel value equals my_list for that person, read right after, at the same list_v. */
async function expectRowValue(payload: Json, person: string, chatId: string) {
  const read = await myList(person, [chatId])
  expect(payload.row).toEqual(read.rows[0])
  expect(payload.list_v).toBe(read.rows[0]!.list_v)
  if (read.people.length > 0) expect(payload.people).toEqual(read.people)
  else expect(payload.people).toBeUndefined()
  expect(payload.read).toBeUndefined()
}

describe('group head channel: line', () => {
  it('keeps the sticker flag on the head, a direct call and an older unread call', async () => {
    const [a, b] = await people(2)
    const group = await chat('group', [a!, b!])
    const dm = await chat('dm', [a!, b!])
    const content = '[附件] sticker.webp (image/webp)\n[URL] https://files.example.test/sticker.webp\n[Size] 12350\n[Kind] file'
    for (const id of [group, dm]) {
      const sticker = randomUUID()
      const { sent } = await act(a!, `INSERT INTO chat.messages(id,chat_id,sender_user_id,content,content_type,is_sticker,to_user_ids)
        VALUES ($1,$2,$3,$4,'attachment',true,$5)`, [sticker, id, a, content, [b!]])
      const event = id === group ? one(sent, `chat:${group}:head`, 'head') : one(sent, `user:${b}`, 'call')
      expect(event.preview).toMatchObject({ id: sticker, is_sticker: true })
      expect((await myList(b!, [id])).rows[0]!.preview.is_sticker).toBe(true)
      if (id === group) {
        await message(group, a!)
        expect((await myList(b!, [group])).rows[0]!.latest_call).toMatchObject({ message_id: sticker, is_sticker: true })
      }
    }
  })

  it('a group rename carries the group line, equal to every member\'s read at its head_seq', async () => {
    const [a, b] = await people(2)
    const g = await chat('group', [a!, b!])
    await message(g, a!)
    const { sent } = await act(a!, "UPDATE chat.chats SET name='renamed' WHERE id=$1", [g])
    const row = one(sent, `chat:${g}:head`, 'row')
    expect(row.line.name).toBe('renamed')
    for (const person of [a!, b!]) {
      const read = (await myList(person, [g])).rows[0]!
      expect(row.line).toEqual(shared(read))
      expect(row.head_seq).toBe(read.head_seq)
    }
    expect(row.line).not.toHaveProperty('settings_v')
  })

  it('a topic rename and a topic seat change carry the topic line; a deleted message carries none', async () => {
    const [a, b] = await people(2)
    const g = await chat('group', [a!, b!])
    const source = await message(g, a!)
    const t = randomUUID()
    await act(a!, "INSERT INTO chat.chats(id,kind,name,creator_user_id,source_chat_id,source_message_id) VALUES ($1,'topic','t',$2,$3,$4)", [t, a, g, source])
    chats.push(t)
    await act(a!, "INSERT INTO chat.chat_members(chat_id,user_id,role) VALUES ($1,$2,'owner')", [t, a])
    await message(t, a!)
    const renamed = one((await act(a!, "UPDATE chat.chats SET name='t2' WHERE id=$1", [t])).sent, `chat:${g}:head`, 'row')
    expect(renamed.topic_id).toBe(t)
    expect(renamed.line).toEqual(shared((await myList(a!, [t])).rows[0]!))
    const seated = one((await act(a!, "INSERT INTO chat.chat_members(chat_id,user_id,role) VALUES ($1,$2,'member')", [t, b])).sent, `chat:${g}:head`, 'row')
    for (const person of [a!, b!]) expect(seated.line).toEqual(shared((await myList(person, [t])).rows[0]!))
    const latest = await message(t, b!)
    const edited = one((await act(b!, "UPDATE chat.messages SET content='edited' WHERE id=$1", [latest])).sent, `chat:${g}:head`, 'row')
    expect(edited.line.preview.preview).toBe('edited')
    expect(edited.line).toEqual(shared((await myList(a!, [t])).rows[0]!))
    const deleted = one((await act(b!, 'UPDATE chat.messages SET deleted_at=now() WHERE id=$1', [latest])).sent, `chat:${g}:head`, 'row')
    expect(deleted.seq).toBeGreaterThan(0)
    expect(deleted).not.toHaveProperty('line')
    expect(deleted).not.toHaveProperty('read')
  })
})

describe('my channel: whole rows', () => {
  it('a direct conversation\'s deleted message gives each person their own row, with the peer', async () => {
    const [a, b] = await people(2)
    const d = await chat('dm', [a!, b!])
    const m = await message(d, a!)
    const { sent } = await act(a!, 'UPDATE chat.messages SET deleted_at=now() WHERE id=$1', [m])
    for (const person of [a!, b!]) await expectRowValue(one(sent, `user:${person}`, 'row'), person, d)
  })

  it('a deleted whisper gives its sender and recipient their rows; my hide gives me mine', async () => {
    const [a, b, c] = await people(3)
    const g = await chat('group', [a!, b!, c!])
    await message(g, c!)
    const w = await message(g, a!, { to: [b!], whisper: true })
    const deleted = await act(a!, 'UPDATE chat.messages SET deleted_at=now() WHERE id=$1', [w])
    for (const person of [a!, b!]) await expectRowValue(one(deleted.sent, `user:${person}`, 'row'), person, g)
    expect(deleted.sent.filter(e => e.topic === `user:${c}` && e.event === 'row')).toHaveLength(0)
    const m = await message(g, c!)
    const hidden = await act(b!, 'UPDATE chat.messages SET deleted_for_user_ids=$2::jsonb WHERE id=$1', [m, JSON.stringify([b])])
    await expectRowValue(one(hidden.sent, `user:${b}`, 'row'), b!, g)
  })

  it('list joined carries the joiner\'s row; past 10 rows in one flush the rest say read: true', async () => {
    const [a] = await people(1)
    const g = await chat('group', [a!])
    await message(g, a!)
    const [joiner] = await people(1)
    const joined = await act(a!, "INSERT INTO chat.chat_members(chat_id,user_id,role) VALUES ($1,$2,'member')", [g, joiner])
    const event = one(joined.sent, `user:${joiner}`, 'list')
    expect(event.kind).toBe('joined')
    await expectRowValue(event, joiner!, g)
    const many = await people(12)
    const bulk = await act(a!, "INSERT INTO chat.chat_members(chat_id,user_id,role) SELECT $1,u,'member' FROM unnest($2::text[]) u", [g, many])
    const events = [...many].sort().map(person => one(bulk.sent, `user:${person}`, 'list'))
    expect(events.every(e => e.kind === 'joined' && /^\d+$/.test(e.list_v))).toBe(true)
    expect(events.filter(e => e.row).length).toBe(10)
    expect(events.filter(e => e.read === true).length).toBe(2)
    expect(events.slice(10).every(e => e.read === true && !e.row)).toBe(true)
  })

  it('self and every list kind carry the seat\'s next list_v; a later read carries the same number', async () => {
    const [a, b] = await people(2)
    const g = await chat('group', [a!, b!])
    await message(g, a!)
    const start = BigInt((await myList(b!, [g])).rows[0]!.list_v)
    const read = one((await act(b!, 'UPDATE chat.chat_members SET last_read_seq=last_read_seq+1, version=version+1 WHERE chat_id=$1 AND user_id=$2', [g, b])).sent, `user:${b}`, 'self')
    expect(BigInt(read.list_v)).toBeGreaterThan(start)
    expect((await myList(b!, [g])).rows[0]!.list_v).toBe(read.list_v)
  })
})

describe('writes that drop a line return its list_v', () => {
  it('archive returns the archived event\'s number; a restore lists the line again with its row', async () => {
    const [a, b] = await people(2)
    const g = await chat('group', [a!, b!])
    await message(g, a!)
    const archived = await act(a!, 'SELECT chat.archive_group_as($1, $2) AS r', [g, a])
    const event = one(archived.sent, `user:${a}`, 'list')
    expect(event.kind).toBe('archived')
    expect(archived.rows[0]!.r).toEqual({ chat_id: g, status: 'archived', list_v: event.list_v })
    expect(one(archived.sent, `user:${b}`, 'list').kind).toBe('archived')
    const restored = await act(a!, "UPDATE chat.chats SET status='active' WHERE id=$1", [g])
    const back = one(restored.sent, `user:${a}`, 'list')
    expect(back.kind).toBe('joined')
    expect(BigInt(back.list_v)).toBeGreaterThan(BigInt(event.list_v))
    await expectRowValue(back, a!, g)
  })

  it('leaving returns the left event\'s number; already absent returns the seat\'s current number', async () => {
    const [a, b] = await people(2)
    const g = await chat('group', [a!, b!])
    const left = await act(b!, 'SELECT chat.remove_group_member_as($1, $2, $3) AS r', [g, b, b])
    const event = one(left.sent, `user:${b}`, 'list')
    expect(event.kind).toBe('left')
    expect(left.rows[0]!.r).toEqual({ status: 'removed', chat_id: g, user_id: b, list_v: event.list_v })
    const again = await act(a!, 'SELECT chat.remove_group_member_as($1, $2, $3) AS r', [g, b, a])
    expect(again.rows[0]!.r).toEqual({ status: 'already_absent', chat_id: g, user_id: b, list_v: event.list_v })
  })

  it('the returned number is the list event\'s own, even when the same commit also changed that seat', async () => {
    const [a, b] = await people(2)
    const g = await chat('group', [a!, b!])
    await message(g, a!)
    const left = await act(b!, 'SELECT chat.remove_group_member_as($1, $2, $3) AS r', [g, b, b], [
      ['UPDATE chat.chat_members SET last_read_seq=last_read_seq+1, version=version+1 WHERE chat_id=$1 AND user_id=$2', [g, b]],
      ['UPDATE chat.chat_members SET is_pinned=true, settings_version=settings_version+1 WHERE chat_id=$1 AND user_id=$2', [g, b]],
    ])
    const mine = left.sent.filter(e => e.topic === `user:${b}` && e.payload.chat_id === g && ['list', 'row', 'self'].includes(e.event))
    expect(mine.map(e => e.event)).toEqual(['list'])
    expect(left.rows[0]!.r.list_v).toBe(mine[0]!.payload.list_v)
  })

  it('archive_topic_as returns the topic seat\'s list event number; an actor with no seat gets its counter, "0" if never numbered', async () => {
    // The creator owns the source group (a group topic is archived by a source manager); `owner` is an admin there
    // with no topic seat.
    const [creator, owner] = await people(2)
    const g = await chat('group', [creator!, owner!])
    await db.query("UPDATE chat.chat_members SET role='admin' WHERE chat_id=$1 AND user_id=$2", [g, owner])
    const source = await message(g, creator!)
    const t = randomUUID()
    await act(creator!, "INSERT INTO chat.chats(id,kind,name,creator_user_id,source_chat_id,source_message_id) VALUES ($1,'topic','t',$2,$3,$4)", [t, creator, g, source])
    chats.push(t)
    await act(creator!, "INSERT INTO chat.chat_members(chat_id,user_id,role) VALUES ($1,$2,'owner')", [t, creator])
    const seated = await act(creator!, 'SELECT chat.archive_topic_as($1, $2, NULL) AS r', [t, creator])
    const event = one(seated.sent, `user:${creator}`, 'list')
    expect(event.kind).toBe('archived')
    expect(seated.rows[0]!.r).toEqual({ chat_id: t, status: 'archived', list_v: event.list_v })
    const t2 = randomUUID()
    await act(creator!, "INSERT INTO chat.chats(id,kind,name,creator_user_id,source_chat_id,source_message_id) VALUES ($1,'topic','t2',$2,$3,$4)", [t2, creator, g, source])
    chats.push(t2)
    await act(creator!, "INSERT INTO chat.chat_members(chat_id,user_id,role) VALUES ($1,$2,'owner')", [t2, creator])
    const seatless = await act(owner!, 'SELECT chat.archive_topic_as($1, $2, NULL) AS r', [t2, owner])
    expect(seatless.sent.filter(e => e.topic === `user:${owner}` && e.payload.chat_id === t2)).toHaveLength(0)
    expect(seatless.rows[0]!.r).toEqual({ chat_id: t2, status: 'archived', list_v: '0' })
  })
})

it('list_v is everywhere the client requires it: every my_list row, every list / row / self event, every RPC return', async () => {
  const [a, b, c] = await people(3)
  const g = await chat('group', [a!, b!])
  const d = await chat('dm', [a!, c!])
  const sent: Sent[] = []
  const returns: Json[] = []
  const run = async (as: string, sql: string, values: unknown[] = []) => {
    const r = await act(as, sql, values); sent.push(...r.sent); return r.rows
  }
  await message(g, a!)
  const dm = await message(d, a!)
  await run(a!, "INSERT INTO chat.chat_members(chat_id,user_id,role) VALUES ($1,$2,'member')", [g, c])
  await run(b!, 'UPDATE chat.chat_members SET last_read_seq=last_read_seq+1, version=version+1 WHERE chat_id=$1 AND user_id=$2', [g, b])
  await run(b!, 'UPDATE chat.chat_members SET is_pinned=true, settings_version=settings_version+1 WHERE chat_id=$1 AND user_id=$2', [g, b])
  await run(b!, "UPDATE chat.chat_members SET notification_level='important', settings_version=settings_version+1 WHERE chat_id=$1 AND user_id=$2", [g, b])
  await run(a!, 'UPDATE chat.messages SET deleted_at=now() WHERE id=$1', [dm])
  const w = await message(g, a!, { to: [b!], whisper: true })
  await run(a!, 'UPDATE chat.messages SET deleted_at=now() WHERE id=$1', [w])
  const m = await message(g, a!)
  await run(b!, 'UPDATE chat.messages SET deleted_for_user_ids=$2::jsonb WHERE id=$1', [m, JSON.stringify([b])])
  returns.push(...(await run(c!, 'SELECT chat.remove_group_member_as($1, $2, $3) AS r', [g, c, c])).map(r => r.r))
  returns.push(...(await run(a!, 'SELECT chat.remove_group_member_as($1, $2, $3) AS r', [g, c, a])).map(r => r.r))
  returns.push(...(await run(a!, 'SELECT chat.archive_group_as($1, $2) AS r', [g, a])).map(r => r.r))
  await run(a!, "UPDATE chat.chats SET status='active' WHERE id=$1", [g])
  const mineEvents = sent.filter(e => e.topic.startsWith('user:') && ['list', 'row', 'self'].includes(e.event))
  expect(new Set(mineEvents.map(e => e.event))).toEqual(new Set(['list', 'row', 'self']))
  for (const e of mineEvents) expect(e.payload.list_v, `${e.event} ${JSON.stringify(e.payload).slice(0, 120)}`).toMatch(/^\d+$/)
  expect(returns).toHaveLength(3)
  for (const r of returns) expect(r.list_v).toMatch(/^\d+$/)
  for (const person of [a!, b!, c!]) {
    const read = await myList(person, null)
    expect(read.rows.length).toBeGreaterThan(0)
    for (const row of read.rows) expect(row.list_v).toMatch(/^\d+$/)
  }
})

it('one preview everywhere: preview_source capped at 1024 characters and marked when cut', async () => {
  const [a, b] = await people(2)
  const g = await chat('group', [a!, b!])
  const content = 'see gugu-chat://somewhere ' + 'x'.repeat(1100)
  const id = randomUUID()
  const { sent } = await act(a!, 'INSERT INTO chat.messages(id,chat_id,sender_user_id,content) VALUES ($1,$2,$3,$4)', [id, g, a, content])
  const head = one(sent, `chat:${g}:head`, 'head')
  expect(head.preview.preview_source).toBe(content.slice(0, 1024))
  expect(head.preview.preview_source_truncated).toBe(true)
  const row = (await myList(b!, [g])).rows[0]!
  expect(row.preview.preview_source).toBe(content.slice(0, 1024))
  expect(row.preview.preview_source_truncated).toBe(true)
  const short = await act(a!, 'INSERT INTO chat.messages(id,chat_id,sender_user_id,content) VALUES ($1,$2,$3,$4)', [randomUUID(), g, a, 'gugu-chat://short'])
  expect(one(short.sent, `chat:${g}:head`, 'head').preview).not.toHaveProperty('preview_source_truncated')
})

it('keeps long reference previews bounded on both a group head and a direct call', async () => {
  const [a, b] = await people(2)
  const group = await chat('group', [a!, b!])
  const dm = await chat('dm', [a!, b!])
  const target = await message(group, a!)
  const link = `gugu-chat://${group}/${target}`
  // Released readers expand a reference only when it occupies a paragraph. For an ordinary
  // reference the first 100 displayed characters stay identical. In the second case the cut
  // removes the trailing prose, so the link alone becomes a reference. We accept that edge
  // to keep events bounded and consistent with a reread, which already caps the source.
  for (const content of [link + '\n\n' + 'x'.repeat(1200), link.padEnd(1024) + 'trailing text']) {
    for (const chatId of [group, dm]) {
      const { sent } = await act(a!, 'INSERT INTO chat.messages(id,chat_id,sender_user_id,content) VALUES ($1,$2,$3,$4)',
        [randomUUID(), chatId, a, content])
      const event = chatId === group ? one(sent, `chat:${group}:head`, 'head') : one(sent, `user:${b}`, 'call')
      const expected = { preview: content.slice(0, 100), preview_source: content.slice(0, 1024), preview_source_truncated: true }
      expect(event.preview).toMatchObject(expected)
      expect((await myList(b!, [chatId])).rows[0]!.preview).toMatchObject(expected)
    }
  }
})

it('computes one list answer per whole-row recipient, including peers and missing rows', async () => {
  const viewers = await people(10)
  const group = await chat('group', viewers)
  const dm = await chat('dm', viewers.slice(0, 2))
  await message(group, viewers[0]!)
  await message(dm, viewers[0]!)
  const requests = [...viewers.map(user => [user, group]), [viewers[0], dm], [viewers[2], dm]]
  const answers = []
  for (const [user, id] of requests) answers.push(await myList(user!, [id!]))
  expect(answers.filter(a => a.rows.length)).toHaveLength(11)
  expect(answers[10]!.people).toHaveLength(1)
  await db.query('BEGIN')
  try {
    // The definer function cannot be inlined. Transaction-local counts exclude concurrent readers.
    await db.query("SET LOCAL track_functions = 'all'")
    const count = async () => Number((await db.query<{ calls: string }>(
      "SELECT pg_stat_get_xact_function_calls('chat_private.my_list_answer(text,text[])'::regprocedure) AS calls")).rows[0]!.calls)
    const calls = [await count()]
    for (const [i, [user, id]] of requests.entries()) {
      const { rows, people } = answers[i]!
      const value = await db.query<Json>('SELECT chat_private.list_row_value($1, $2) AS payload', [user, id])
      expect(value.rows[0]!.payload).toEqual(rows.length ? { row: rows[0], ...(people.length ? { people } : {}) } : {})
      calls.push(await count())
    }
    expect(calls.slice(1).map((n, i) => n - calls[i]!)).toEqual(requests.map(() => 1))
  } finally { await db.query('ROLLBACK') }
})

it('uses the same list_v inside and outside each whole row in a mixed flush', async () => {
  const [a, b] = await people(2) as [string, string]
  const id = await chat('dm', [a, b])
  await message(id, a)
  const { sent } = await act(b, 'SELECT chat.flush_chat_events()', [], [
    ["SELECT chat.note_chat_event($1, 'mine|' || $1 || '|' || $2 || '|1')", [id, b]],
    ["SELECT chat.note_chat_event($1, 'people|' || $1 || '|2')", [id]],
    ["SELECT chat.note_chat_event($1, 'self|' || $1 || '|' || $2 || '|read')", [id, b]],
  ])
  const mine = sent.filter(e => e.topic === `user:${b}` && e.payload.chat_id === id)
  const rows = mine.filter(e => e.event === 'row').map(e => e.payload)
  expect(mine.map(e => e.event).sort()).toEqual(['row', 'row', 'self'])
  expect(rows.map(row => row.seq).sort()).toEqual([1, 2])
  expect(rows.map(p => p.row.list_v)).toEqual(rows.map(p => p.list_v))
  expect(new Set(mine.map(e => e.payload.list_v)).size).toBe(3)
  const last = rows.reduce((x, y) => BigInt(x.list_v) > BigInt(y.list_v) ? x : y)
  await expectRowValue(last, b, id)
})

it('budgets ten whole rows independently in each flush of one transaction', async () => {
  const members = await people(12)
  const id = await chat('group', members)
  const note = "SELECT chat.note_list($1, u, 'joined') FROM unnest($2::text[]) u"
  const { sent } = await act(members[0]!, 'SELECT chat.flush_chat_events()', [], [
    [note, [id, members.slice(0, 6)]], ['SELECT chat.flush_chat_events()', []],
    [note, [id, members.slice(6)]],
  ])
  const joins = sent.filter(e => e.event === 'list' && e.payload.chat_id === id)
  expect(joins).toHaveLength(12)
  expect(joins.every(e => e.payload.row && !e.payload.read)).toBe(true)
})
