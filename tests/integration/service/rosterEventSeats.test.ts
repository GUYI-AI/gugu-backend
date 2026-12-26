import { randomUUID } from 'node:crypto'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

/**
 * Roster events carry who joined or left (20261213080000): room {kind: 'roster', v, seats?} on chat:<conversation> and
 * roster {chat_id, v, seats?} on chat:<group>:head, the seats read at commit; open_chat's reads[] carry joined_seq;
 * events_since answers room. list_rosters' seats carry joined_seq and last_read_seq (20261213160100).
 */
const url = process.env.GUGU_INTEGRATION_DATABASE_URL ?? process.env.GUGU_DATABASE_URL ?? ''
let db: pg.Client, other: pg.Client
beforeAll(async () => {
  const parsed = new URL(url)
  if (!['postgres:', 'postgresql:'].includes(parsed.protocol) || !['localhost', '127.0.0.1', '[::1]'].includes(parsed.hostname)) {
    throw new Error('rosterEventSeats requires disposable loopback PostgreSQL')
  }
  db = new pg.Client({ connectionString: url }); other = new pg.Client({ connectionString: url })
  await db.connect(); await other.connect()
  await db.query("SET statement_timeout='20s'"); await other.query("SET statement_timeout='20s'")
})
const users: string[] = [], chats: string[] = []
afterAll(async () => {
  await db.query('DELETE FROM chat.chats WHERE id=ANY($1::text[])', [chats])
  await db.query('DELETE FROM auth.users WHERE id::text=ANY($1::text[])', [users])
  await db.query('DELETE FROM identity.users WHERE id=ANY($1::text[])', [users])
  await db.query('DELETE FROM chat.account_revision_heads WHERE user_id=ANY($1::text[])', [users])
  await db.end(); await other.end()
})

async function people(n: number, name = 'roster test'): Promise<string[]> {
  const ids = Array.from({ length: n }, () => randomUUID())
  await db.query("INSERT INTO auth.users(id,email) SELECT id::uuid, id || '@roster.invalid' FROM unnest($1::text[]) id", [ids])
  await db.query("INSERT INTO identity.users(id,type,display_name) SELECT id,'human',$2 FROM unnest($1::text[]) id ON CONFLICT (id) DO NOTHING", [ids, name])
  await db.query('UPDATE identity.users SET display_name=$2 WHERE id=ANY($1::text[])', [ids, name])
  users.push(...ids)
  return ids
}
async function agentOf(owner: string): Promise<string> {
  const agent = randomUUID(); users.push(agent)
  const device = 'roster-' + agent
  await db.query("INSERT INTO identity.gugu_devices(device_id,user_id,label,hostname,platform) VALUES ($1,$2::uuid,'t','t','darwin')", [device, owner])
  await db.query("INSERT INTO identity.users(id,type,display_name,owner_user_id,device_id) VALUES ($1,'agent','roster agent',$2,$3)", [agent, owner, device])
  return agent
}
async function group(members: string[]): Promise<string> {
  const id = randomUUID()
  await db.query("INSERT INTO chat.chats(id,kind,name,creator_user_id,max_members) VALUES ($1,'group','roster test',$2,500)", [id, members[0]])
  await db.query("INSERT INTO chat.chat_members(chat_id,user_id,role) SELECT $1,u,CASE WHEN u=$2 THEN 'owner' ELSE 'member' END FROM unnest($3::text[]) u", [id, members[0], members])
  chats.push(id)
  return id
}
type Sent = { topic: string; event: string; payload: Record<string, any> }
/** Run one transaction as `as` (one or more statements), and return the channel events it sent, in send order. */
async function act(as: string, steps: [string, unknown[]][], client: pg.Client = db): Promise<Sent[]> {
  const before = (await client.query<{ t: string }>('SELECT clock_timestamp()::text AS t')).rows[0]!.t
  await client.query('BEGIN')
  try {
    await client.query("SELECT set_config('request.jwt.claims',$1,true)", [JSON.stringify({ sub: as, role: 'authenticated' })])
    for (const [sql, values] of steps) await client.query(sql, values)
    await client.query('COMMIT')
  } catch (error) { await client.query('ROLLBACK'); throw error }
  return sentSince(before)
}
async function sentSince(before: string): Promise<Sent[]> {
  return (await db.query<Sent>(`SELECT topic,event,payload FROM realtime.messages
    WHERE inserted_at >= $1::timestamptz AND topic LIKE ANY($2) ORDER BY inserted_at, id`,
    [before, chats.map(c => `chat:${c}%`)])).rows
}
const insert = (g: string, ...ids: string[]): [string, unknown[]] =>
  ["INSERT INTO chat.chat_members(chat_id,user_id,role) SELECT $1,u,'member' FROM unnest($2::text[]) u", [g, ids]]
const remove = (g: string, id: string): [string, unknown[]] => ['DELETE FROM chat.chat_members WHERE chat_id=$1 AND user_id=$2', [g, id]]
const post = (c: string, from: string, to: string[] | null = null): [string, unknown[]] =>
  ['INSERT INTO chat.messages(id,chat_id,sender_user_id,content,to_user_ids) VALUES ($1,$2,$3,$4,$5)', [randomUUID(), c, from, 'roster', to]]
// Realtime stamps each broadcast payload with its own id; the rest is what the database sent. In version order.
const payloads = (events: Sent[]) => events.map(({ payload: { id: _id, ...rest } }) => rest).sort((x, y) => x.v - y.v)
const room = (events: Sent[], c: string) => payloads(events.filter(e => e.topic === `chat:${c}` && e.event === 'room' && e.payload.kind === 'roster'))
const head = (events: Sent[], c: string) => payloads(events.filter(e => e.topic === `chat:${c}:head` && e.event === 'roster'))
async function readAs<T extends pg.QueryResultRow>(user: string, sql: string, values: unknown[]): Promise<T[]> {
  await db.query('BEGIN')
  try {
    await db.query("SELECT set_config('request.jwt.claims',$1,true)", [JSON.stringify({ sub: user, role: 'authenticated' })])
    await db.query('SET LOCAL ROLE authenticated')
    return (await db.query<T>(sql, values)).rows
  } finally { await db.query('ROLLBACK') }
}
const latestSeq = async (c: string) => Number((await db.query<{ s: string }>('SELECT next_message_seq - 1 AS s FROM chat.chats WHERE id=$1', [c])).rows[0]!.s)

describe('roster events carry who joined or left', () => {
  it('a join carries the seat, its identity, read position 0 and joined_seq; the head carries the same seats', async () => {
    const [a, b] = await people(2)
    const g = await group([a!])
    await act(a!, [post(g, a!), post(g, a!)])
    const sent = await act(a!, [insert(g, b!)])
    const [lean] = (await readAs<{ r: any }>(a!, 'SELECT chat.list_rosters($1) AS r', [[g]]))[0]!.r.people.filter((p: any) => p.id === b)
    const tuple = (await readAs<{ r: any }>(a!, 'SELECT chat.list_rosters($1) AS r', [[g]]))[0]!.r.rooms[0].seats.find((s: any) => s[0] === b)
    const seat = { user_id: b, type: 'human', left: false, role: 'member', listen_mode: 'active', last_read_seq: 0, joined_seq: 2,
      joined_at: tuple[4], person: { display_name: lean.display_name, created_at: lean.created_at, gugu_number: lean.gugu_number } }
    // list_rosters' fifth element is the seat's joined_at, the same value the event carries; then joined_seq, last_read_seq.
    expect(tuple).toEqual([b, 'member', 'human', 'active', expect.any(String), 2, 0])
    expect(room(sent, g)).toEqual([{ kind: 'roster', v: 2, seats: [seat] }])
    expect(head(sent, g)).toEqual([{ chat_id: g, v: 2, seats: [seat] }])
    // person is list_rosters' identity cell without id and type, field for field.
    const { id: _id, type: _type, ...cell } = lean
    expect(room(sent, g)[0]!.seats[0].person).toEqual(cell)
  })

  it('joining and marking read in one transaction: the seat carries the read position it commits with', async () => {
    const [a, b] = await people(2)
    const g = await group([a!])
    await act(a!, [post(g, a!), post(g, a!), post(g, a!)])
    const sent = await act(a!, [insert(g, b!), ["SELECT set_config('request.jwt.claims',$1,true)", [JSON.stringify({ sub: b, role: 'authenticated' })]],
      ['SELECT * FROM chat.mark_read($1, 2)', [g]]])
    // The read event goes out at its statement (before the roster event, sent at commit), with the same position.
    expect(sent.filter(e => e.topic === `chat:${g}` && e.event === 'read').map(e => [e.payload.user_id, e.payload.last_read_seq])).toEqual([[b, 2]])
    expect(room(sent, g)[0]!.seats).toEqual([expect.objectContaining({ user_id: b, left: false, last_read_seq: 2, joined_seq: 3 })])
  })

  it('a leave carries left only; join and leave in one transaction cancel out: seats [], v still moves', async () => {
    const [a, b, c] = await people(3)
    const g = await group([a!, b!])
    const left = await act(b!, [remove(g, b!)])
    expect(room(left, g)).toEqual([{ kind: 'roster', v: 2, seats: [{ user_id: b, type: 'human', left: true }] }])
    const both = await act(a!, [insert(g, c!), remove(g, c!)])
    expect(room(both, g)).toEqual([{ kind: 'roster', v: 3, seats: [] }])
    expect(head(both, g)).toEqual([{ chat_id: g, v: 3, seats: [] }])
  })

  it('a seat that leaves because its account was erased still carries a type', async () => {
    const [a, b, c] = await people(3)
    const g = await group([a!, b!, c!])
    const before = (await db.query<{ t: string }>('SELECT clock_timestamp()::text AS t')).rows[0]!.t
    await db.query('DELETE FROM auth.users WHERE id=$1', [b])
    expect(room(await sentSince(before), g).flatMap(event => event.seats)).toEqual([{ user_id: b, type: 'human', left: true }])
  })

  it('a role or listen_mode change is a seat with left: false and no person', async () => {
    const [a, b] = await people(2)
    const g = await group([a!, b!])
    const sent = await act(a!, [["UPDATE chat.chat_members SET role='admin', listen_mode='passive' WHERE chat_id=$1 AND user_id=$2", [g, b]]])
    expect(room(sent, g)).toEqual([{ kind: 'roster', v: 2, seats: [
      { user_id: b, type: 'human', left: false, role: 'admin', listen_mode: 'passive', last_read_seq: 0, joined_seq: 0 }] }])
  })

  it('leaving and joining again is a new join point', async () => {
    const [a, b] = await people(2)
    const g = await group([a!, b!])
    await act(a!, [post(g, a!)])
    await act(b!, [remove(g, b!)])
    await act(a!, [post(g, a!), post(g, a!)])
    const back = await act(a!, [insert(g, b!)])
    expect(room(back, g)[0]!.seats).toEqual([expect.objectContaining({ user_id: b, left: false, last_read_seq: 0, joined_seq: 3, person: expect.any(Object) })])
    const [open] = await readAs<{ o: any }>(a!, 'SELECT chat.open_chat($1) AS o', [g])
    expect(open!.o.reads.find((r: any) => r.user_id === b)).toEqual({ user_id: b, last_read_seq: 0, joined_seq: 3 })
  })

  it('leaving and joining again in one transaction is a new seat: new joined_at, joined_seq and person', async () => {
    const [a, b] = await people(2)
    const g = await group([a!, b!])
    await act(a!, [post(g, a!)])
    const before = (await db.query<{ j: string }>('SELECT to_jsonb(joined_at) #>> \'{}\' AS j FROM chat.chat_members WHERE chat_id=$1 AND user_id=$2', [g, b])).rows[0]!.j
    const again = await act(a!, [remove(g, b!), insert(g, b!)])
    const [seat] = room(again, g)[0]!.seats
    const tuple = (await readAs<{ r: any }>(a!, 'SELECT chat.list_rosters($1) AS r', [[g]]))[0]!.r.rooms[0].seats.find((s: any) => s[0] === b)
    expect(seat).toEqual(expect.objectContaining({ user_id: b, left: false, joined_seq: 1, joined_at: tuple[4], person: expect.any(Object) }))
    expect(seat.joined_at).not.toBe(before)
  })

  it('a topic seat pulled in by a message joins before that message; its role is list_rosters\' role', async () => {
    const [a, b] = await people(2)
    const g = await group([a!, b!])
    await act(a!, [["UPDATE chat.chat_members SET role='admin' WHERE chat_id=$1 AND user_id=$2", [g, b]]])
    const source = randomUUID()
    await act(a!, [['INSERT INTO chat.messages(id,chat_id,sender_user_id,content) VALUES ($1,$2,$3,$4)', [source, g, a, 'src']]])
    const topic = randomUUID(); chats.push(topic)
    await db.query("INSERT INTO chat.chats(id,kind,name,creator_user_id,source_chat_id,source_message_id) VALUES ($1,'topic','t',$2,$3,$4)", [topic, a, g, source])
    await db.query("INSERT INTO chat.chat_members(chat_id,user_id,role) VALUES ($1,$2,'owner')", [topic, a])
    await act(a!, [post(topic, a!), post(topic, a!)])
    const sent = await act(a!, [post(topic, a!, [b!])])
    const seats = room(sent, topic)[0]!.seats
    const roster = (await readAs<{ r: any }>(a!, 'SELECT chat.list_rosters($1) AS r', [[topic]]))[0]!.r.rooms[0].seats
    expect(seats).toEqual([expect.objectContaining({ user_id: b, left: false, joined_seq: 2, role: roster.find((s: any) => s[0] === b)[1] })])
    expect(seats[0].role).toBe('admin')
    expect(await latestSeq(topic)).toBe(3)
  })

  it('a role change in a group is a roster event in each of its topics where the member sits, and only there', async () => {
    const [a, b] = await people(2)
    const g = await group([a!, b!])
    const topics: string[] = []
    for (let i = 0; i < 3; i++) {
      const source = randomUUID(), topic = randomUUID(); chats.push(topic); topics.push(topic)
      await act(a!, [['INSERT INTO chat.messages(id,chat_id,sender_user_id,content) VALUES ($1,$2,$3,$4)', [source, g, a, 'src']]])
      await db.query("INSERT INTO chat.chats(id,kind,name,creator_user_id,source_chat_id,source_message_id) VALUES ($1,'topic','t',$2,$3,$4)", [topic, a, g, source])
      await db.query("INSERT INTO chat.chat_members(chat_id,user_id,role) SELECT $1,u,'member' FROM unnest($2::text[]) u", [topic, i < 2 ? [a, b] : [a]])
    }
    const sent = await act(a!, [["UPDATE chat.chat_members SET role='admin' WHERE chat_id=$1 AND user_id=$2", [g, b]]])
    expect(room(sent, g)[0]!.seats).toEqual([expect.objectContaining({ user_id: b, role: 'admin' })])
    for (const topic of topics.slice(0, 2)) {
      expect(room(sent, topic)).toEqual([{ kind: 'roster', v: 2, seats: [
        { user_id: b, type: 'human', left: false, role: 'admin', listen_mode: 'active', last_read_seq: 0, joined_seq: 0 }] }])
    }
    expect(room(sent, topics[2]!)).toEqual([])
    // A listen_mode change in the group is the group seat's own: topics' seats keep theirs.
    const quiet = await act(a!, [["UPDATE chat.chat_members SET listen_mode='passive' WHERE chat_id=$1 AND user_id=$2", [g, b]]])
    expect(topics.flatMap(t => room(quiet, t))).toEqual([])
  })

  it('an archived agent leaves and comes back with the read position and join point it kept; a removed one leaves', async () => {
    const [owner] = await people(1)
    const agent = await agentOf(owner!)
    const g = await group([owner!, agent])
    await act(owner!, [post(g, owner!), post(g, owner!)])
    await db.query('UPDATE chat.chat_members SET last_read_seq=2 WHERE chat_id=$1 AND user_id=$2', [g, agent])
    // The join instant it keeps, as JSON renders it (list_rosters orders seats by it).
    const joinedAt = (await db.query<{ j: string }>('SELECT to_jsonb(joined_at) #>> \'{}\' AS j FROM chat.chat_members WHERE chat_id=$1 AND user_id=$2', [g, agent])).rows[0]!.j
    const archived = await act(owner!, [['UPDATE identity.users SET session_archived_at=now() WHERE id=$1', [agent]]])
    expect(room(archived, g)).toEqual([{ kind: 'roster', v: 2, seats: [{ user_id: agent, type: 'agent', left: true }] }])
    const restored = await act(owner!, [['UPDATE identity.users SET session_archived_at=NULL WHERE id=$1', [agent]]])
    expect(room(restored, g)).toEqual([{ kind: 'roster', v: 3, seats: [expect.objectContaining({
      user_id: agent, type: 'agent', left: false, last_read_seq: 2, joined_seq: 0, joined_at: joinedAt, person: expect.objectContaining({ owner_user_id: owner }) })] }])
    const removed = await act(owner!, [['SELECT identity.archive_user($1, true)', [agent]]])
    expect(room(removed, g)).toEqual([{ kind: 'roster', v: 4, seats: [{ user_id: agent, type: 'agent', left: true }] }])
    expect(head(removed, g)).toEqual([{ chat_id: g, v: 4, seats: [{ user_id: agent, type: 'agent', left: true }] }])
  })

  it('past 32 seats, or past 16384 bytes, the event carries no seats and v still moves', async () => {
    const [a] = await people(1)
    const g = await group([a!])
    const many = await people(33)
    const sent = await act(a!, [insert(g, ...many)])
    expect(room(sent, g)).toEqual([{ kind: 'roster', v: 2 }])
    expect(head(sent, g)).toEqual([{ chat_id: g, v: 2 }])
    const exactly = await people(32)
    expect(room(await act(a!, [insert(g, ...exactly)]), g)[0]!.seats).toHaveLength(32)
    const wide = await people(30, 'x'.repeat(120))
    await db.query('UPDATE identity.users SET avatar=$2 WHERE id=ANY($1::text[])', [wide, 'https://avatars.invalid/' + 'a'.repeat(500)])
    expect(room(await act(a!, [insert(g, ...wide)]), g)).toEqual([{ kind: 'roster', v: 4 }])
  })

  it('a transaction that flushes early and changes the roster again sends two events, v and v + 1', async () => {
    // remove_group_member_as flushes its events itself (to return list_v); a second call in the same transaction is a
    // second event. Nothing in the repository runs two in one transaction today; the numbering stays gap-free if one does.
    const [a, b, c] = await people(3)
    const g = await group([a!, b!, c!])
    const sent = await act(a!, [['SELECT chat.remove_group_member_as($1,$2,$3)', [g, b, a]], ['SELECT chat.remove_group_member_as($1,$2,$3)', [g, c, a]]])
    expect(room(sent, g)).toEqual([
      { kind: 'roster', v: 2, seats: [{ user_id: b, type: 'human', left: true }] },
      { kind: 'roster', v: 3, seats: [{ user_id: c, type: 'human', left: true }] }])
  })

  it('two concurrent transactions on one roster: numbers follow commit order with no gap', async () => {
    const [a, b, c] = await people(3)
    const g = await group([a!])
    const before = (await db.query<{ t: string }>('SELECT clock_timestamp()::text AS t')).rows[0]!.t
    // Two transactions change one roster at once: the second waits for the first's membership row work, and each takes
    // the next number when it commits.
    await db.query('BEGIN'); await db.query(...insert(g, b!))
    await other.query('BEGIN')
    const waiting = other.query(...insert(g, c!))
    await new Promise(resolve => setTimeout(resolve, 300))
    await db.query('COMMIT')
    await waiting; await other.query('COMMIT')
    const events = room(await sentSince(before), g)
    expect(events.map(e => [e.v, e.seats.map((s: any) => s.user_id)])).toEqual([[2, [b]], [3, [c]]])
  })

  it('only those who may read the channel see the event', async () => {
    const [a, b, outsider] = await people(3)
    const g = await group([a!])
    await act(a!, [insert(g, b!)])
    const count = async (who: string) => Number((await readAs<{ n: string }>(who,
      "SELECT count(*) AS n FROM realtime.messages WHERE topic = ANY($1) AND event IN ('room','roster')", [[`chat:${g}`, `chat:${g}:head`]]))[0]!.n)
    expect(await count(b!)).toBeGreaterThan(0)
    expect(await count(outsider!)).toBe(0)
  })

  it('open_chat reads carry joined_seq (0 for a seat from before any message, as for one from before recording, 20261214152000); events_since answers room', async () => {
    const [a, b] = await people(2)
    const g = await group([a!, b!])
    const [open] = await readAs<{ o: any }>(a!, 'SELECT chat.open_chat($1) AS o', [g])
    expect(open!.o.reads).toEqual(expect.arrayContaining([{ user_id: a, last_read_seq: 0, joined_seq: 0 }, { user_id: b, last_read_seq: 0, joined_seq: 0 }]))
    expect(open!.o.room.roster).toEqual({ v: 1 })
    const [since] = await readAs<{ e: any }>(a!, 'SELECT chat.events_since($1, 0) AS e', [g])
    expect(since!.e.room).toEqual({ roster: { v: 1 }, settings: { v: 0 }, tasks: { v: 0 }, announcements: { v: 0 } })
  })
})

describe('list_rosters seats carry joined_seq and last_read_seq, as open_chat reads[] give them', () => {
  const tuples = async (viewer: string, c: string) =>
    (await readAs<{ r: any }>(viewer, 'SELECT chat.list_rosters($1) AS r', [[c]]))[0]!.r.rooms[0] as { roster_v: number; seats: any[][] }
  /** Every seat's sixth and seventh elements, against open_chat's reads[] of the same room, member by member. */
  async function sameAsOpenChat(viewer: string, c: string): Promise<any[][]> {
    const { seats } = await tuples(viewer, c)
    const [open] = await readAs<{ o: any }>(viewer, 'SELECT chat.open_chat($1) AS o', [c])
    expect(seats.map(s => ({ user_id: s[0], last_read_seq: s[6], joined_seq: s[5] })).sort((x, y) => x.user_id.localeCompare(y.user_id)))
      .toEqual(open!.o.reads)
    return seats
  }

  it('a new seat, an old seat (joined before any message: 0), a reader and a rejoin match open_chat member by member', async () => {
    const [a, b, c, d] = await people(4)
    const g = await group([a!, b!])
    // b sat here before the first message: join point 0, as for a seat from before recording (20261214152000).
    await act(a!, [post(g, a!), post(g, a!), post(g, a!)])
    await act(a!, [insert(g, c!, d!)])
    await act(c!, [['SELECT * FROM chat.mark_read($1, 3)', [g]]])
    let seats = await sameAsOpenChat(a!, g)
    const of = (id: string) => seats.find(s => s[0] === id)!.slice(5)
    expect([of(b!), of(c!), of(d!)]).toEqual([[0, 0], [3, 3], [3, 0]])
    expect(seats.every(s => typeof s[6] === 'number')).toBe(true)
    // d leaves after reading, misses two messages, and comes back: a new join point and the new row's read position.
    await act(d!, [['SELECT * FROM chat.mark_read($1, 3)', [g]]])
    await act(d!, [remove(g, d!)])
    await act(a!, [post(g, a!), post(g, a!)])
    const back = await act(a!, [insert(g, d!)])
    seats = await sameAsOpenChat(a!, g)
    expect(of(d!)).toEqual([5, 0])
    // The roster event that brought d back carries the same two values.
    expect(room(back, g)[0]!.seats).toEqual([expect.objectContaining({ user_id: d, joined_seq: 5, last_read_seq: 0 })])
  })

  it('a topic seat carries the topic row\'s values, as open_chat of the topic', async () => {
    const [a, b] = await people(2)
    const g = await group([a!, b!])
    const source = randomUUID(), topic = randomUUID(); chats.push(topic)
    await act(a!, [['INSERT INTO chat.messages(id,chat_id,sender_user_id,content) VALUES ($1,$2,$3,$4)', [source, g, a, 'src']], post(g, a!)])
    await act(b!, [['SELECT * FROM chat.mark_read($1, 2)', [g]]])
    await db.query("INSERT INTO chat.chats(id,kind,name,creator_user_id,source_chat_id,source_message_id) VALUES ($1,'topic','t',$2,$3,$4)", [topic, a, g, source])
    await act(a!, [insert(topic, a!, b!), post(topic, a!)])
    const seats = await sameAsOpenChat(b!, topic)
    expect(seats.find(s => s[0] === b)!.slice(5)).toEqual([0, 0])
  })

  it('an archived agent is not seated; restored, it carries the join point and read position it kept', async () => {
    const [owner] = await people(1)
    const agent = await agentOf(owner!)
    const g = await group([owner!, agent])
    await act(owner!, [post(g, owner!), post(g, owner!)])
    await db.query('UPDATE chat.chat_members SET last_read_seq=2, joined_seq=1 WHERE chat_id=$1 AND user_id=$2', [g, agent])
    await act(owner!, [['UPDATE identity.users SET session_archived_at=now() WHERE id=$1', [agent]]])
    expect((await sameAsOpenChat(owner!, g)).map(s => s[0])).toEqual([owner])
    await act(owner!, [['UPDATE identity.users SET session_archived_at=NULL WHERE id=$1', [agent]]])
    expect((await sameAsOpenChat(owner!, g)).find(s => s[0] === agent)!.slice(5)).toEqual([1, 2])
  })

  it('roster_v and the seats come from one snapshot: a read beside an open join sees all of it or none of it', async () => {
    const [a] = await people(1)
    const g = await group([a!])
    const joiners = await people(4)
    // Each join is one transaction: one seat in, its read position set, roster_v + 1. A read while it is open (after both
    // statements, before commit) sees the old roster whole; a read after commit sees the new one whole.
    const expectState = async (n: number) => {
      const { roster_v, seats } = await tuples(a!, g)
      expect(roster_v).toBe(n + 1)
      expect(seats.filter(s => s[0] !== a).map(s => [s[0], s[6]])).toEqual(joiners.slice(0, n).map((j, i) => [j, i + 1]))
    }
    for (const [i, j] of joiners.entries()) {
      await other.query('BEGIN')
      try {
        await other.query(...insert(g, j))
        await other.query('UPDATE chat.chat_members SET last_read_seq=$3 WHERE chat_id=$1 AND user_id=$2', [g, j, i + 1])
        await expectState(i)
      } catch (error) { await other.query('ROLLBACK'); throw error }
      await other.query('COMMIT')
      await expectState(i + 1)
    }
  })

  it('a read position moves without roster_v: roster_v is not a read watermark', async () => {
    const [a, b] = await people(2)
    const g = await group([a!, b!])
    await act(a!, [post(g, a!), post(g, a!)])
    const before = await tuples(a!, g)
    await act(b!, [['SELECT * FROM chat.mark_read($1, 2)', [g]]])
    const after = await tuples(a!, g)
    expect(after.roster_v).toBe(before.roster_v)
    expect([before, after].map(t => t.seats.find(s => s[0] === b)![6])).toEqual([0, 2])
  })

  it('a source group member without a topic seat reads the topic\'s seats with read positions: a topic is a compartment of its group', async () => {
    const [a, b, watcher] = await people(3)
    const g = await group([a!, b!, watcher!])
    const source = randomUUID(), topic = randomUUID(); chats.push(topic)
    await act(a!, [['INSERT INTO chat.messages(id,chat_id,sender_user_id,content) VALUES ($1,$2,$3,$4)', [source, g, a, 'src']]])
    await db.query("INSERT INTO chat.chats(id,kind,name,creator_user_id,source_chat_id,source_message_id) VALUES ($1,'topic','t',$2,$3,$4)", [topic, a, g, source])
    await act(a!, [insert(topic, a!, b!), post(topic, a!)])
    await act(b!, [['SELECT * FROM chat.mark_read($1, 1)', [topic]]])
    // What a topic member's open_chat says, the watcher's roster read carries too.
    const seen = (await tuples(watcher!, topic)).seats
    expect(seen.map(s => s.length)).toEqual([7, 7])
    expect(seen).toEqual(await sameAsOpenChat(b!, topic))
  })

  it('a reader of the first five elements (released clients) reads the same seat as before', async () => {
    const [a, b] = await people(2)
    const g = await group([a!, b!])
    const { seats } = await tuples(a!, g)
    const rows = (await db.query<any>(`SELECT cm.user_id, cm.role, u.type, cm.listen_mode, to_jsonb(cm.joined_at) #>> '{}' AS joined_at
      FROM chat.chat_members cm JOIN identity.users u ON u.id = cm.user_id WHERE cm.chat_id=$1 ORDER BY cm.joined_at, cm.user_id`, [g])).rows
    // As the released parser does: const [user_id, role, type, listenMode, joinedAt] = seat.
    expect(seats.map(([user_id, role, type, listen_mode, joined_at]) => ({ user_id, role, type, listen_mode, joined_at }))).toEqual(rows)
    expect(seats.every(s => s.length === 7)).toBe(true)
  })
})
