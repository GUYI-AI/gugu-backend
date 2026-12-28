import { randomUUID } from 'node:crypto'
import pg from 'pg'
import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from 'vitest'

/**
 * chat.list_rosters (20261212200504): many rooms' lean rosters in one read. Its seats are, room by room, the rows
 * chat.list_member_ids returns (who, role, listen mode), plus each member's type, join time, join point and read position; people[] carries each seated person and
 * each seated agent's owner once.
 */
let db: pg.Client
beforeAll(async () => {
  const url = new URL(process.env.GUGU_INTEGRATION_DATABASE_URL ?? '')
  if (!['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)) throw new Error('listRosters requires disposable loopback PostgreSQL')
  db = new pg.Client({ connectionString: url.href })
  await db.connect()
})
beforeEach(async () => { await db.query('BEGIN'); await db.query("SET LOCAL statement_timeout='20s'") })
afterEach(async () => { await db.query('ROLLBACK') })
afterAll(async () => { await db?.end() })

async function people(n: number): Promise<string[]> {
  const ids = Array.from({ length: n }, () => randomUUID())
  await db.query("INSERT INTO auth.users(id,email) SELECT id::uuid, id || '@rosters.invalid' FROM unnest($1::text[]) id", [ids])
  await db.query("INSERT INTO identity.users(id,type,display_name) SELECT id,'human','rosters ' || left(id,4) FROM unnest($1::text[]) id ON CONFLICT (id) DO NOTHING", [ids])
  return ids
}
async function agentOf(owner: string): Promise<string> {
  const id = randomUUID(), device = `rosters-${randomUUID()}`
  await db.query("INSERT INTO identity.gugu_devices(device_id,user_id,label,hostname,platform) VALUES ($1,$2,'rosters','isolated','linux')", [device, owner])
  await db.query("INSERT INTO identity.users(id,type,display_name,owner_user_id,device_id) VALUES ($1,'agent','rosters agent',$2,$3)", [id, owner, device])
  return id
}
async function room(kind: 'group' | 'topic', members: Array<[string, string]>, source?: { chat: string; message: string }): Promise<string> {
  const id = randomUUID()
  await db.query('INSERT INTO chat.chats(id,kind,name,creator_user_id,source_chat_id,source_message_id) VALUES ($1,$2,$3,$4,$5,$6)',
    [id, kind, 'rosters ' + kind, members[0]![0], source?.chat ?? null, source?.message ?? null])
  await db.query("INSERT INTO chat.chat_members(chat_id,user_id,role,listen_mode,inbox_published_at) SELECT $1,u,r,'passive',now() FROM unnest($2::text[],$3::text[]) x(u,r)",
    [id, members.map(m => m[0]), members.map(m => m[1])])
  return id
}
async function as<T>(user: string, sql: string, args: unknown[] = []): Promise<T[]> {
  await db.query("SELECT set_config('request.jwt.claims',$1,true)", [JSON.stringify({ sub: user, role: 'authenticated' })])
  await db.query('SET LOCAL ROLE authenticated')
  const rows = (await db.query(sql, args)).rows as T[]
  await db.query('RESET ROLE')
  return rows
}
type Rosters = { rooms: Array<{ chat_id: string; complete: boolean; roster_v: number; seats: Array<[string, string, string, string | null, string, number, number]> }>; people: Array<Record<string, unknown>>; complete: boolean }
const rosters = async (user: string, ids: string[] | null = null) => (await as<{ v: Rosters }>(user, 'SELECT chat.list_rosters($1) v', [ids]))[0]!.v

it('answers every group of my list with the seats list_member_ids shows, and their people once', async () => {
  const [me, b, c] = await people(3)
  const agent = await agentOf(c!)
  const g1 = await room('group', [[me!, 'owner'], [b!, 'admin'], [agent, 'member']])
  const g2 = await room('group', [[b!, 'owner'], [me!, 'member'], [c!, 'member']])
  const message = randomUUID()
  await db.query("INSERT INTO chat.messages(id,chat_id,sender_user_id,content,content_type) VALUES ($1,$2,$3,'from','text')", [message, g1, b])
  const topicOfG1 = await room('topic', [[b!, 'owner']], { chat: g1, message })
  const notMine = await room('group', [[b!, 'owner'], [c!, 'member']])
  // A removed agent leaves the roster as it leaves list_member_ids.
  const gone = await agentOf(b!)
  await db.query("INSERT INTO chat.chat_members(chat_id,user_id,role,listen_mode) VALUES ($1,$2,'member','passive')", [g2, gone])
  await db.query('UPDATE identity.users SET removed_at=now() WHERE id=$1', [gone])

  const whole = await rosters(me!)
  expect(whole.complete).toBe(true)
  expect(whole.rooms.map(r => r.chat_id).sort()).toEqual([g1, g2].sort())
  for (const r of whole.rooms) {
    const today = await as<{ user_id: string; role: string; listen_mode: string | null }>(me!, 'SELECT * FROM chat.list_member_ids($1)', [r.chat_id])
    expect(r.complete).toBe(true)
    expect(r.seats.map(([id, role, , listen]) => [id, role, listen]).sort())
      .toEqual(today.map(t => [t.user_id, t.role, t.listen_mode]).sort())
  }
  const ofG1 = whole.rooms.find(r => r.chat_id === g1)!
  expect(ofG1.seats.find(s => s[0] === agent)![2]).toBe('agent')
  // Each seated person once, plus the agent's owner who sits in no room of mine here.
  expect(whole.people.map(p => p.id).sort()).toEqual([me, b, c, agent].sort())
  expect(new Set(whole.people.map(p => p.id)).size).toBe(whole.people.length)

  // By id: a topic of my group (I have no seat in it) answers as list_member_ids does; a stranger's group is absent.
  const some = await rosters(me!, [topicOfG1, notMine])
  expect(some.rooms.map(r => r.chat_id)).toEqual([topicOfG1])
  const today = await as<{ user_id: string; role: string; listen_mode: string | null }>(me!, 'SELECT * FROM chat.list_member_ids($1)', [topicOfG1])
  expect(some.rooms[0]!.seats.map(([id, role, , listen]) => [id, role, listen]).sort()).toEqual(today.map(t => [t.user_id, t.role, t.listen_mode]).sort())
  // list_member_ids refuses a stranger's group (20261220150000), without its name.
  await db.query('SAVEPOINT stranger')
  await expect(as(me!, 'SELECT * FROM chat.list_member_ids($1)', [notMine])).rejects.toThrow('You cannot read this chat: it does not exist, or you are not a member of it.')
  await db.query('ROLLBACK TO SAVEPOINT stranger')
})

it('carries the roster version roster events carry', async () => {
  const [me, b, c] = await people(3)
  const g = await room('group', [[me!, 'owner'], [b!, 'member']])
  const before = (await rosters(me!, [g])).rooms[0]!.roster_v
  await db.query("INSERT INTO chat.chat_members(chat_id,user_id,role,listen_mode) VALUES ($1,$2,'member','passive')", [g, c])
  // The roster version is taken when the change is published (at commit); publish it now.
  await db.query('SET CONSTRAINTS ALL IMMEDIATE')
  const after = (await rosters(me!, [g])).rooms[0]!
  expect(after.roster_v).toBeGreaterThan(before)
  expect(after.roster_v).toBe(Number((await db.query('SELECT roster_v FROM chat.chat_event_heads WHERE chat_id=$1', [g])).rows[0].roster_v))
  expect(after.seats.map(s => s[0])).toContain(c)
})

it('refuses more than 200 ids and a caller who is not live', async () => {
  const [me] = await people(1)
  await db.query('SAVEPOINT a')
  await expect(rosters(me!, Array.from({ length: 201 }, () => randomUUID()))).rejects.toMatchObject({ code: '22023' })
  await db.query('ROLLBACK TO SAVEPOINT a')
  await db.query("SELECT set_config('request.jwt.claims',$1,true)", [JSON.stringify({ sub: me, role: 'authenticated', app_metadata: { gugu_account_kind: 'extension_kind' } })])
  await db.query('SET LOCAL ROLE authenticated')
  expect((await db.query('SELECT chat.list_rosters(NULL)')).rowCount).toBe(1)
  await db.query('ROLLBACK TO SAVEPOINT a')
  await db.query('UPDATE identity.users SET removed_at=now() WHERE id=$1', [me])
  await expect(rosters(me!)).rejects.toMatchObject({ code: '42501' })
  await db.query('ROLLBACK TO SAVEPOINT a')
})

it('uses the same active seats as the public view without adding a public column or granting access to the private view', async () => {
  const view = 'chat_private.active_seat_positions'
  const { rows: [definitions] } = await db.query(`
    SELECT pg_get_viewdef('chat.active_members'::regclass, false) AS visible,
           pg_get_viewdef($1::regclass, false) AS internal, reloptions
      FROM pg_class WHERE oid = $1::regclass`, [view])
  expect(definitions.reloptions).toContain('security_invoker=true')
  expect(definitions.visible).not.toContain('m.joined_seq')
  expect(definitions.internal.replace(/,\s+m\.joined_seq(?=\s+FROM)/, '')).toBe(definitions.visible)
  const { rows } = await db.query(`
    SELECT rolname FROM pg_roles
     WHERE rolname IN ('anon', 'authenticated', 'service_role', 'gugu_files')
       AND has_any_column_privilege(oid, $1::regclass, 'SELECT')`, [view])
  expect(rows).toEqual([])
})

it('returns the join point and read position for this room in both reads, even with the same member in another room', async () => {
  const [me, peer] = await people(2)
  const groups: string[] = []
  for (const count of [1, 2]) {
    const id = await room('group', [[me!, 'owner']])
    groups.push(id)
    await db.query(`INSERT INTO chat.messages(id,chat_id,sender_user_id,content,content_type)
      SELECT gen_random_uuid()::text,$1,$2,'before','text' FROM generate_series(1,$3::int)`, [id, me, count])
    await db.query("INSERT INTO chat.chat_members(chat_id,user_id,role,listen_mode) VALUES ($1,$2,'member','passive')", [id, peer])
    await db.query("INSERT INTO chat.messages(id,chat_id,sender_user_id,content,content_type) VALUES ($1,$2,$3,'after','text')", [randomUUID(), id, me])
    await db.query('UPDATE chat.chat_members SET last_read_seq=$3 WHERE chat_id=$1 AND user_id=$2', [id, peer, count + 1])
  }
  const { rooms } = await rosters(me!, groups)
  for (const [index, id] of groups.entries()) {
    const seat = rooms.find(room => room.chat_id === id)!.seats.find(row => row[0] === peer)!
    expect(seat.slice(5)).toEqual([index + 1, index + 2])
    const [opened] = await as<{ reads: unknown[] }>(me!, "SELECT chat.open_chat($1)->'reads' AS reads", [id])
    expect(opened!.reads).toContainEqual({ user_id: peer, joined_seq: index + 1, last_read_seq: index + 2 })
  }
})
