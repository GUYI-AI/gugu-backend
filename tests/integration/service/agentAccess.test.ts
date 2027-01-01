/**
 * hooks.agent_access is the one answer to who may use or manage an agent.
 *
 * The first block states what each gate and management call does for the agent's owner and for other people. It holds
 * both with and without the release that moved those calls onto the hook, which is what shows nothing changed for
 * anyone. The second block replaces the hook inside a rolled-back transaction and shows every call follows it.
 *
 * Only against a disposable loopback database.
 */
import { randomUUID } from 'node:crypto'
import { Client } from 'pg'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'

let db: Client
let owner: string, other: string, member: string
let agent: string, sibling: string, foreign: string, bot: string, room: string, otherRoom: string, request: string
let agentName: string

beforeAll(async () => {
  const url = new URL(process.env.GUGU_INTEGRATION_DATABASE_URL ?? '')
  if (!['postgres:', 'postgresql:'].includes(url.protocol) || !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)
    || url.searchParams.getAll('host').some(host => !host.startsWith('/'))) {
    throw new Error('agentAccess requires a disposable loopback database')
  }
  db = new Client({ connectionString: url.href })
  await db.connect()
})
afterAll(async () => { await db?.end() })

beforeEach(async () => {
  await db.query('BEGIN')
  ;[owner, other, member, agent, sibling, foreign, room, otherRoom] = Array.from({ length: 8 }, () => randomUUID())
  agentName = 'access-' + agent
  for (const uid of [owner, other, member]) {
    await db.query(`INSERT INTO auth.users(id,aud,role,email,raw_app_meta_data,raw_user_meta_data,created_at,updated_at)
      VALUES ($1,'authenticated','authenticated',$2,'{}','{}',now(),now())`, [uid, uid + '@agent-access.invalid'])
    await db.query(`INSERT INTO identity.users(id,type,display_name) VALUES ($1,'human',$2)
      ON CONFLICT (id) DO NOTHING`, [uid, 'person-' + uid.slice(0, 8)])
  }
  const devices: Record<string, string> = {}
  for (const uid of [owner, other]) {
    devices[uid] = randomUUID()
    await db.query(`INSERT INTO identity.gugu_devices(device_id,user_id,machine_id,label,hostname,platform,status)
      VALUES ($1,$2,$3,'access','access','linux','online')`, [devices[uid], uid, randomUUID()])
  }
  for (const [id, uid, name] of [[agent, owner, agentName], [sibling, owner, 'sibling-' + sibling], [foreign, other, 'foreign-' + foreign]]) {
    await db.query(`INSERT INTO identity.users(id,type,display_name,owner_user_id,device_id,desired_status)
      VALUES ($1,'agent',$2,$3,$4,'online')`, [id, name, uid, devices[uid!]])
  }
  // `room` is the owner's group, `otherRoom` is the other person's; each has the other two as plain members.
  for (const [chat, boss] of [[room, owner], [otherRoom, other]]) {
    await db.query(`INSERT INTO chat.chats(id,kind,name,creator_user_id) VALUES ($1,'group','access',$2)`, [chat, boss])
    for (const uid of [owner, other, member]) {
      await db.query('INSERT INTO chat.chat_members(chat_id,user_id,role) VALUES ($1,$2,$3)',
        [chat, uid, uid === boss ? 'owner' : 'member'])
    }
  }
  await signedIn(owner)
  bot = (await db.query(`SELECT agent_user_id FROM identity.create_bot('access bot')`)).rows[0].agent_user_id
  await signedOut()
  request = randomUUID()
  await db.query(`INSERT INTO identity.friend_requests(id,sender_id,receiver_id,status) VALUES ($1,$2,$3,'pending')`,
    [request, member, agent])
})
afterEach(async () => {
  try { await db.query('RESET ROLE') } finally { await db.query('ROLLBACK') }
})

async function signedIn(uid: string) {
  await db.query('SET LOCAL ROLE authenticated')
  await db.query("SELECT set_config('request.jwt.claims',$1,true)", [JSON.stringify({ sub: uid, role: 'authenticated' })])
}
async function signedOut() {
  await db.query('RESET ROLE')
  await db.query("SELECT set_config('request.jwt.claims','',true)")
}

/** What one signed-in call does, undone afterwards so that calls do not affect each other. */
async function outcome(uid: string, sql: string, params: unknown[]): Promise<string> {
  await db.query('SAVEPOINT call')
  try {
    await signedIn(uid)
    const { rows } = await db.query(sql, params)
    return String(rows[0]?.result ?? 'nothing')
  } catch (error) {
    return 'refused: ' + (error as Error).message
  } finally {
    await db.query('ROLLBACK TO SAVEPOINT call')
    await signedOut()
  }
}

/** Every gate: finding the agent, private chat, and each way of bringing it into a group. */
async function gates(uid: string, target = agent, name = agentName) {
  const group = uid === other ? otherRoom : room
  return {
    search: await outcome(uid, 'SELECT count(*) AS result FROM identity.search_users($1) WHERE id=$2', [name, target]),
    privateChat: await outcome(uid, `SELECT CASE WHEN chat.open_dm($1) IS NULL THEN 'no chat' ELSE 'opened' END AS result`, [target]),
    add: await outcome(uid, `SELECT chat.add_group_agent_v2($1,$2,'hi',$3)->>'status' AS result`, [group, target, uid]),
    invite: await outcome(uid, `SELECT chat.request_group_invitation_as_v2($1,$2,'hi',$3)->>'status' AS result`, [group, target, uid]),
    preview: await outcome(uid, `SELECT chat.check_invite_policy_as($1,ARRAY[$2::text],$3)->>'answer' AS result`, [group, target, uid]),
    previewNewGroup: await outcome(uid, `SELECT chat.check_invite_policy_as(NULL,ARRAY[$1::text],$2)->>'answer' AS result`, [target, uid]),
    newGroup: await outcome(uid, `SELECT (chat.create_gugu_group($1,'new',$2,$3::jsonb)).kind AS result`,
      [randomUUID(), uid, JSON.stringify([{ user_id: target, role: 'member' }])]),
  }
}

/** Every management call. The agent sits in both groups so that the seat calls have something to act on. */
async function management(uid: string) {
  for (const chat of [room, otherRoom]) {
    await db.query(`INSERT INTO chat.chat_members(chat_id,user_id,role) VALUES ($1,$2,'member') ON CONFLICT DO NOTHING`, [chat, agent])
  }
  // A group the caller does not manage, so that only the caller's hold on the agent can allow a seat change.
  const group = uid === other ? room : otherRoom
  return {
    stop: await outcome(uid, `SELECT (identity.set_agent_desired_status($1,'offline')).desired_status AS result`, [agent]),
    model: await outcome(uid, `SELECT CASE WHEN identity.set_agent_model_selection($1,'{"source":"default"}') IS NULL
      THEN 'none' ELSE 'queued' END AS result`, [agent]),
    remove: await outcome(uid, 'SELECT identity.remove_owned_agent($1)::text AS result', [agent]),
    archive: await outcome(uid, `SELECT identity.archive_user($1,false)->>'remove_social_identity' AS result`, [agent]),
    listenMode: await outcome(uid, `SELECT chat.set_agent_listen_mode_as($1,$2,'passive',$3)->>'listen_mode' AS result`, [group, agent, uid]),
    leaveGroup: await outcome(uid, `SELECT chat.remove_group_member_as($1,$2,$3)->>'status' AS result`, [group, agent, uid]),
    declineRequest: await outcome(uid, 'SELECT identity.reject_friend_request_by_id($1)::text AS result', [request]),
    disableBot: await outcome(uid, 'SELECT identity.set_bot_disabled($1,true)::text AS result', [bot]),
    botOrigin: await outcome(uid, `SELECT identity.set_bot_origin($1,NULL)::text AS result`, [bot]),
    botToken: await outcome(uid, `SELECT CASE WHEN identity.rotate_bot_token($1) IS NULL THEN 'none' ELSE 'rotated' END AS result`, [bot]),
  }
}

const notOwned = 'refused: agent_not_owned'
const asOwner = {
  search: '1', privateChat: 'opened', add: 'joined', invite: 'joined', preview: 'allow', previewNewGroup: 'allow', newGroup: 'group',
}
const asStranger = {
  search: '0',
  privateChat: 'refused: Cannot open a DM with an agent you do not own; use the shared group',
  add: notOwned,
  invite: 'refused: invitee_not_visible',
  preview: notOwned,
  previewNewGroup: notOwned,
  newGroup: 'refused: initial_member_requires_invitation',
}
const managed = {
  stop: 'offline', model: 'queued', remove: '', archive: 'false', listenMode: 'passive', leaveGroup: 'removed', declineRequest: '',
  disableBot: '', botOrigin: '', botToken: 'rotated',
}
const unmanaged = {
  stop: 'refused: Agent desired status is not writable by current user',
  model: 'refused: Agent model selection is not writable by current user',
  remove: 'refused: Agent is not owned by current user',
  archive: 'refused: Identity is not owned by current user',
  listenMode: 'refused: agent_owner_or_group_manager_required',
  leaveGroup: 'refused: group_manager_required',
  declineRequest: 'refused: Friend request not found',
  disableBot: 'refused: not your bot',
  botOrigin: 'refused: not your bot',
  botToken: 'refused: not your bot',
}

describe('the same outcomes as before', () => {
  it('lets the owner through every gate', async () => {
    expect(await gates(owner)).toEqual(asOwner)
  })

  it('keeps everyone else out of every gate', async () => {
    expect(await gates(other)).toEqual(asStranger)
  })

  it('lets an agent bring in another agent of its own owner, and no one else’s', async () => {
    await db.query(`INSERT INTO chat.chat_members(chat_id,user_id,role) VALUES ($1,$2,'member')`, [room, agent])
    const invite = (target: string) => outcome(owner,
      `SELECT chat.request_group_invitation_as_v2($1,$2,'hi',$3)->>'status' AS result`, [room, target, agent])
    expect(await invite(sibling)).toBe('joined')
    expect(await invite(foreign)).toBe('refused: invitee_not_visible')
  })

  it('lets the owner manage the agent and its bot', async () => {
    expect(await management(owner)).toEqual(managed)
  })

  it('refuses every management call to anyone else', async () => {
    expect(await management(other)).toEqual(unmanaged)
  })
})

describe('every call asks hooks.agent_access', () => {
  const replaceHook = (rows: string) => db.query(`CREATE OR REPLACE FUNCTION hooks.agent_access(p_person text, p_agent text)
    RETURNS TABLE (agent_id text, access text) LANGUAGE sql STABLE SET search_path = pg_catalog AS $$ ${rows} $$`)
  // Rows for every agent the test made, whatever p_agent asks: the callers pick out their own.
  const rows = (person: string, answer: string) => `SELECT u.id, ${answer} FROM identity.users u
    WHERE u.id IN ('${agent}', '${sibling}', '${bot}') AND p_person = '${person}'`

  it('lets someone who may use the agent through the gates, but not manage it', async () => {
    await replaceHook(rows(other, "'use'"))
    expect(await gates(other)).toEqual(asOwner)
    expect(await management(other)).toEqual(unmanaged)
  })

  it('lets someone who may manage the agent do both', async () => {
    await replaceHook(rows(other, "'manage'"))
    expect(await gates(other)).toEqual(asOwner)
    expect(await management(other)).toEqual(managed)
  })

  it('takes the widest of several rows', async () => {
    await replaceHook(`${rows(other, "'use'")} UNION ALL ${rows(other, "'manage'")}`)
    expect(await management(other)).toEqual(managed)
  })

  it.each([
    ['no row', 'SELECT NULL::text, NULL::text WHERE false'],
    ['a NULL access', 'NULL::text'],
    ['an unknown access', "'anything else'"],
  ])('refuses the owner too when the hook answers with %s', async (_name, answer) => {
    await replaceHook(answer.startsWith('SELECT') ? answer : rows(owner, answer))
    expect(await gates(owner)).toEqual(asStranger)
    expect(await management(owner)).toEqual(unmanaged)
  })
})
