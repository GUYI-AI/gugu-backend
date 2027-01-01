/**
 * One person answers for an agent's seat in a group: they leave, it leaves; it joins a topic, they join with it.
 *
 * The first block states what happens to the agent's owner. It holds both with and without the release that moved
 * these rules from the owner to the seat's record, which is what shows nothing changed for anyone. The second block
 * records someone else on a seat and shows that the rules follow the record.
 *
 * Only against a disposable loopback database.
 */
import { randomUUID } from 'node:crypto'
import { Client } from 'pg'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'

let db: Client
let boss: string, owner: string, peer: string, agent: string, sibling: string, room: string
let names: Map<string, string>

beforeAll(async () => {
  const url = new URL(process.env.GUGU_INTEGRATION_DATABASE_URL ?? '')
  if (!['postgres:', 'postgresql:'].includes(url.protocol) || !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)
    || url.searchParams.getAll('host').some(host => !host.startsWith('/'))) {
    throw new Error('agentCompanion requires a disposable loopback database')
  }
  db = new Client({ connectionString: url.href })
  await db.connect()
})
afterAll(async () => { await db?.end() })

beforeEach(async () => {
  await db.query('BEGIN')
  ;[boss, owner, peer, agent, sibling, room] = Array.from({ length: 6 }, () => randomUUID())
  names = new Map([[boss, 'boss'], [owner, 'owner'], [peer, 'peer'], [agent, 'agent'], [sibling, 'sibling']])
  for (const uid of [boss, owner, peer]) {
    await db.query(`INSERT INTO auth.users(id,aud,role,email,raw_app_meta_data,raw_user_meta_data,created_at,updated_at)
      VALUES ($1,'authenticated','authenticated',$2,'{}','{}',now(),now())`, [uid, uid + '@agent-companion.invalid'])
    await db.query(`INSERT INTO identity.users(id,type,display_name) VALUES ($1,'human',$2)
      ON CONFLICT (id) DO NOTHING`, [uid, names.get(uid)])
  }
  const device = randomUUID()
  await db.query(`INSERT INTO identity.gugu_devices(device_id,user_id,machine_id,label,hostname,platform,status)
    VALUES ($1,$2,$3,'companion','companion','linux','online')`, [device, owner, randomUUID()])
  for (const id of [agent, sibling]) {
    await db.query(`INSERT INTO identity.users(id,type,display_name,owner_user_id,device_id,desired_status)
      VALUES ($1,'agent',$2,$3,$4,'online')`, [id, names.get(id), owner, device])
  }
  await db.query(`INSERT INTO chat.chats(id,kind,name,creator_user_id) VALUES ($1,'group','companion',$2)`, [room, boss])
  await db.query(`INSERT INTO chat.chat_members(chat_id,user_id,role) VALUES ($1,$2,'owner'),($1,$3,'member'),($1,$4,'member')`,
    [room, boss, owner, peer])
})
afterEach(async () => {
  try { await db.query('RESET ROLE') } finally { await db.query('ROLLBACK') }
})

/** One call as a signed-in person, kept. */
async function as(uid: string, sql: string, params: unknown[] = []) {
  await db.query('SET LOCAL ROLE authenticated')
  await db.query("SELECT set_config('request.jwt.claims',$1,true)", [JSON.stringify({ sub: uid, role: 'authenticated' })])
  const { rows } = await db.query(sql, params)
  await db.query('RESET ROLE')
  await db.query("SELECT set_config('request.jwt.claims','',true)")
  return rows
}
async function refusal(run: () => Promise<unknown>) {
  await db.query('SAVEPOINT denied')
  try { await run(); return 'accepted' }
  catch (error) { return (error as Error).message }
  finally { await db.query('ROLLBACK TO SAVEPOINT denied') }
}
const seats = async (chat: string) => (await db.query('SELECT user_id FROM chat.chat_members WHERE chat_id=$1', [chat]))
  .rows.map(row => names.get(row.user_id) ?? row.user_id).sort()

const add = (who = agent, by = owner, asUser = by) =>
  as(by, `SELECT chat.add_group_agent_v2($1,$2,'hi',$3)->>'status' AS status`, [room, who, asUser])
const openTopic = async (by: string, members: string[] = [], asUser = by, source = room) =>
  (await as(by, `SELECT chat_id FROM chat.create_topic($1,NULL,'T',$2,$3)`, [source, members, asUser]))[0].chat_id as string
const leave = (who: string, chat = room) => as(who, 'SELECT chat.remove_group_member_as($1,$2,$2)', [chat, who])
const addToTopic = (by: string, topic: string, who = agent) =>
  as(by, 'SELECT chat.add_topic_members($1,ARRAY[$2::text])', [topic, who])
const mention = (by: string, topic: string, who = agent) =>
  as(by, `INSERT INTO chat.messages(id,chat_id,sender_user_id,content,to_user_ids)
    VALUES($1,$2,$3,'Can you help?',ARRAY[$4::text])`, [randomUUID(), topic, by, who])
/** A manager-approved group, and a request for the agent made by its sibling, which already sits there. */
async function pendingRequest() {
  await add(sibling)
  await db.query('UPDATE chat.chats SET agent_join_approval=true WHERE id=$1', [room])
  expect(await add(agent, owner, sibling)).toEqual([{ status: 'pending_approval' }])
  return (await db.query('SELECT id FROM chat.group_join_requests WHERE chat_id=$1 AND requester_user_id=$2', [room, agent])).rows[0].id
}
const approve = (request: string) => as(boss, 'SELECT chat.decide_group_join($1,true,$2)', [request, boss])

describe('the same outcomes as before', () => {
  it('takes the agents out of the group and its topics when their owner leaves', async () => {
    await add()
    await add(sibling)
    const topic = await openTopic(peer, [agent])
    expect(await seats(topic)).toEqual(['agent', 'owner', 'peer'])
    await leave(owner)
    expect(await seats(room)).toEqual(['boss', 'peer'])
    expect(await seats(topic)).toEqual(['peer'])
  })

  it('takes the agent out of a topic only when its owner leaves that topic', async () => {
    await add()
    const topic = await openTopic(peer, [agent])
    await leave(owner, topic)
    expect(await seats(topic)).toEqual(['peer'])
    expect(await seats(room)).toEqual(['agent', 'boss', 'owner', 'peer'])
  })

  it.each([['mentions it there', mention], ['adds it there', addToTopic]])(
    'seats the owner with the agent when someone else %s', async (_name, bring) => {
      await add()
      const topic = await openTopic(peer)
      expect(await seats(topic)).toEqual(['peer'])
      await bring(peer, topic)
      expect(await seats(topic)).toEqual(['agent', 'owner', 'peer'])
    })

  it('seats the owner with an agent that opens a topic, in the group already or not', async () => {
    await add()
    expect(await seats(await openTopic(owner, [], agent))).toEqual(['agent', 'owner'])
    expect(await seats(await openTopic(owner, [], sibling))).toEqual(['owner', 'sibling'])
    expect(await seats(room)).toEqual(['agent', 'boss', 'owner', 'peer', 'sibling'])
  })

  it('seats the owner with the agent in a topic grown from their private chat', async () => {
    const dm = (await as(owner, 'SELECT chat.open_dm($1) AS id', [agent]))[0].id as string
    expect(await seats(await openTopic(owner, [agent], owner, dm))).toEqual(['agent', 'owner'])
  })

  it('lets a manager approve a request while the owner is there, and not after', async () => {
    const request = await pendingRequest()
    await db.query('SAVEPOINT waiting')
    await approve(request)
    expect(await seats(room)).toEqual(['agent', 'boss', 'owner', 'peer', 'sibling'])
    await db.query('ROLLBACK TO SAVEPOINT waiting')
    await leave(owner)
    expect(await refusal(() => approve(request))).toBe('join_request_agent_owner_left')
  })
})

describe('the rules read who put the agent in', () => {
  const recorded = async (chat = room, who = agent) =>
    (await db.query('SELECT admitted_by FROM chat.chat_members WHERE chat_id=$1 AND user_id=$2', [chat, who])).rows
      .map(row => row.admitted_by && (names.get(row.admitted_by) ?? row.admitted_by))
  const recordPeer = () => db.query('UPDATE chat.chat_members SET admitted_by=$3 WHERE chat_id=$1 AND user_id=$2', [room, agent, peer])

  it('records the caller, the requester of an approved request, and nothing outside groups', async () => {
    const request = await pendingRequest()
    await approve(request)
    expect(await recorded(room, sibling)).toEqual(['owner'])
    expect(await recorded()).toEqual(['owner'])
    const dm = (await as(owner, 'SELECT chat.open_dm($1) AS id', [agent]))[0].id as string
    expect(await recorded(dm)).toEqual([null])
    expect(await recorded(await openTopic(owner, [agent]))).toEqual([null])
  })

  it('records another person who seats an agent they may bring in, and the owner otherwise', async () => {
    // An extension can let someone besides the owner bring an agent in; chat.group_related is where that is asked.
    await db.query(`CREATE OR REPLACE FUNCTION chat.group_related(p_actor text, p_target text) RETURNS boolean
      LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO ''
      AS $$ SELECT COALESCE(p_actor = '${peer}' AND p_target = '${agent}', false) $$`)
    await db.query("SELECT set_config('request.jwt.claims',$1,true)", [JSON.stringify({ sub: peer })])
    await db.query('SELECT chat.insert_group_member($1,$2)', [room, agent])
    await db.query('SELECT chat.insert_group_member($1,$2)', [room, sibling])
    expect([await recorded(), await recorded(room, sibling)]).toEqual([['peer'], ['owner']])
  })

  it('takes the agent out when that person leaves, and not when its owner does', async () => {
    await add()
    await add(sibling)
    await recordPeer()
    await db.query('SAVEPOINT seated')
    await leave(owner)
    expect(await seats(room)).toEqual(['agent', 'boss', 'peer'])
    await db.query('ROLLBACK TO SAVEPOINT seated')
    await leave(peer)
    expect(await seats(room)).toEqual(['boss', 'owner', 'sibling'])
  })

  it('seats that person with the agent in a topic, and follows them out of it', async () => {
    await add()
    await recordPeer()
    const added = await openTopic(boss)
    await addToTopic(boss, added)
    expect(await seats(added)).toEqual(['agent', 'boss', 'peer'])
    expect(await seats(await openTopic(owner, [], agent))).toEqual(['agent', 'peer'])
    await leave(peer, added)
    expect(await seats(added)).toEqual(['boss'])
    expect(await seats(room)).toEqual(['agent', 'boss', 'owner', 'peer'])
  })
})
