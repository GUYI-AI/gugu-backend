// The sandbox rule (20261225110000_invite_policy): who is asked before an addition, through every door that adds someone.
// Authenticated role and real JWT claims; every case rolls back, except the concurrent one, which cleans up after itself.
import { randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { BEGIN_READING_REVISIONS } from '../../support/revisionTransaction'

interface DatabaseClient {
  connect(): Promise<void>
  end(): Promise<void>
  query<Row = never>(sql: string, values?: unknown[]): Promise<{ rows: Row[] }>
}
const { Client } = createRequire(import.meta.url)('pg') as { Client: new (config: { connectionString: string }) => DatabaseClient }
const url = (process.env.GUGU_INTEGRATION_DATABASE_URL ?? '').trim()

let database: DatabaseClient
let ids: Awaited<ReturnType<typeof seed>>

async function asUser(id: string, db = database) {
  await db.query('SET LOCAL role TO authenticated')
  await db.query("SELECT set_config('request.jwt.claims', $1, true)", [JSON.stringify({ sub: id, role: 'authenticated' })])
}
async function asServer<T>(work: () => Promise<T>): Promise<T> {
  await database.query('RESET role')
  return work()
}
async function call<T = Record<string, unknown>>(as: string, sql: string, values: unknown[], db = database): Promise<T> {
  await asUser(as, db)
  const { rows } = await db.query<{ result: T }>(`SELECT ${sql} AS result`, values)
  await db.query('RESET role')
  return rows[0]!.result
}
async function refusal(as: string, sql: string, values: unknown[]): Promise<string> {
  await database.query('SAVEPOINT refused')
  try {
    await call(as, sql, values)
  } catch (error) {
    await database.query('ROLLBACK TO SAVEPOINT refused')
    return (error as Error).message
  }
  throw new Error('Expected the call to be refused, but it succeeded')
}

/** ann (rule on, agents a1 a2), ben (agent b1), cat outside every group. */
async function seed(db: DatabaseClient) {
  const people = { ann: randomUUID(), ben: randomUUID(), cat: randomUUID() }
  const agents = { a1: randomUUID(), a2: randomUUID(), b1: randomUUID(), c1: randomUUID() }
  const group = randomUUID()
  for (const [name, id] of Object.entries(people)) {
    await db.query(`INSERT INTO auth.users (id,aud,role,email,raw_app_meta_data,raw_user_meta_data,created_at,updated_at)
      VALUES ($1,'authenticated','authenticated',$2,'{"provider":"email","providers":["email"]}','{}',now(),now())`, [id, `${id}@invite-policy.invalid`])
    await db.query(`INSERT INTO identity.users (id,type,display_name) VALUES ($1,'human',$2)
      ON CONFLICT (id) DO UPDATE SET display_name = EXCLUDED.display_name`, [id, name])
    await db.query(`INSERT INTO identity.gugu_devices (device_id,user_id,label,hostname,platform) VALUES ($1,$2,'fixture','fixture','darwin')`, [`d-${id}`, id])
  }
  for (const [name, owner] of [['a1', people.ann], ['a2', people.ann], ['b1', people.ben], ['c1', people.cat]] as const) {
    await db.query(`INSERT INTO identity.users (id,type,display_name,owner_user_id,device_id) VALUES ($1,'agent',$2,$3,$4)`, [agents[name], name, owner, `d-${owner}`])
  }
  await db.query(`INSERT INTO chat.chats (id,kind,name,creator_user_id) VALUES ($1,'group','rule',$2)`, [group, people.ann])
  await db.query(`INSERT INTO chat.chat_members (chat_id,user_id,role) VALUES ($1,$2,'owner')`, [group, people.ann])
  await db.query(`INSERT INTO identity.user_settings (user_id,scope,config) VALUES ($1,'user','{"sandbox_rule":true}')
    ON CONFLICT (user_id,scope) DO UPDATE SET config = identity.user_settings.config || EXCLUDED.config`, [people.ann])
  return { ...people, ...agents, group }
}
const setRule = (config: string) => asServer(() => database.query(`UPDATE identity.user_settings SET config = $2 WHERE user_id = $1 AND scope = 'user'`, [ids.ann, config]))
const seat = (...users: string[]) => asServer(async () => {
  for (const user of users) await database.query(`INSERT INTO chat.chat_members (chat_id,user_id,role) VALUES ($1,$2,'member')`, [ids.group, user])
})
const seated = (user: string) => asServer(async () =>
  (await database.query(`SELECT 1 FROM chat.active_members WHERE chat_id=$1 AND user_id=$2`, [ids.group, user])).rows.length === 1)
let launch = 0
const REPORT = 'identity.report_agent_sandbox($1,$2,$3,$4)'
const report = (owner: string, agent: string, on: boolean, seq = ++launch, device = `d-${owner}`) => call<boolean>(owner, REPORT, [agent, device, seq, on])

const ADD = 'chat.add_group_agent_v2($1,$2,NULL,$3,p_confirmed=>$4)'
const ADD_OLD = 'chat.add_group_agent($1,$2,NULL,$3)'
const INVITE = `chat.request_group_invitation_as_v2($1,$2,'hello',$3,$4)`
const INVITE_OLD = `chat.request_group_invitation_as($1,$2,'hello',$3)`
const CHECK = 'chat.check_invite_policy_as($1,$2,$3)'
const PROVISION = `(SELECT to_jsonb(p) FROM identity.provision_agent_in_chat($1,'maker','explicit','claude-code',$2,NULL,$3,false) p)`
const TASKPAGE = `(SELECT to_jsonb(p) FROM identity.provision_taskpage_agent($1,'maker','explicit','claude-code',$2,NULL,$3,NULL,'project',NULL) p)`
const NEEDS_CONFIRMATION = /invite_confirmation_required/
const REFUSED = /invite_refused_agent_to_agent/

beforeAll(async () => {
  if (!['127.0.0.1', 'localhost', '[::1]'].includes(new URL(url).hostname)) throw new Error('invitePolicy.test requires a disposable loopback database')
  database = new Client({ connectionString: url })
  await database.connect()
})
afterAll(async () => { await database?.end() })
beforeEach(async () => {
  await database.query(BEGIN_READING_REVISIONS)
  ids = await seed(database)
})
afterEach(async () => { await database.query('ROLLBACK') })

describe('adding an agent', () => {
  it('is not judged while the rule is off, unset or not a plain true', async () => {
    await seat(ids.ben)
    for (const config of ['{}', '{"sandbox_rule":false}', '{"sandbox_rule":"true"}']) {
      await setRule(config)
      expect(await call(ids.ann, CHECK, [ids.group, [ids.a1], ids.ann])).toEqual({ answer: 'allow' })
    }
    expect(await call(ids.ann, ADD_OLD, [ids.group, ids.a1, ids.ann])).toMatchObject({ status: 'joined' })
  })
  it('is not judged among the person and their own agents', async () => {
    expect(await call(ids.ann, ADD_OLD, [ids.group, ids.a1, ids.ann])).toMatchObject({ status: 'joined' })
    expect(await call(ids.ann, ADD_OLD, [ids.group, ids.a2, ids.ann])).toMatchObject({ status: 'joined' })
  })
  it('needs the person once somebody else is there, and changes nothing before', async () => {
    await seat(ids.ben)
    expect(await refusal(ids.ann, ADD_OLD, [ids.group, ids.a1, ids.ann])).toMatch(NEEDS_CONFIRMATION)
    expect(await refusal(ids.ann, ADD, [ids.group, ids.a1, ids.ann, false])).toMatch(NEEDS_CONFIRMATION)
    expect(await refusal(ids.ann, ADD, [ids.group, ids.a1, ids.ann, null])).toMatch(NEEDS_CONFIRMATION)
    expect(await seated(ids.a1)).toBe(false)
    expect(await call(ids.ann, ADD, [ids.group, ids.a1, ids.ann, true])).toMatchObject({ status: 'joined' })
    // Already seated: a repeat asks nothing.
    expect(await call(ids.ann, ADD_OLD, [ids.group, ids.a1, ids.ann])).toMatchObject({ status: 'already_member' })
  })
  it('is let through when every agent is sandboxed, and not when one stopped being', async () => {
    await seat(ids.ben, ids.b1)
    await report(ids.ann, ids.a1, true)
    expect(await refusal(ids.ann, ADD_OLD, [ids.group, ids.a1, ids.ann])).toMatch(NEEDS_CONFIRMATION)
    await report(ids.ben, ids.b1, true)
    expect(await call(ids.ann, CHECK, [ids.group, [ids.a1], ids.ann])).toEqual({ answer: 'allow' })
    await report(ids.ben, ids.b1, false)
    expect(await refusal(ids.ann, ADD_OLD, [ids.group, ids.a1, ids.ann])).toMatch(NEEDS_CONFIRMATION)
    await report(ids.ben, ids.b1, true)
    expect(await call(ids.ann, ADD_OLD, [ids.group, ids.a1, ids.ann])).toMatchObject({ status: 'joined' })
  })
  it("follows the initiator's rule, not another member's", async () => {
    await seat(ids.ben)
    expect(await call(ids.ben, ADD_OLD, [ids.group, ids.b1, ids.ben])).toMatchObject({ status: 'joined' })
  })
  it('is refused when an agent adds another agent, confirmed or not, even among its own', async () => {
    await seat(ids.a1)
    for (const confirmed of [false, true]) {
      expect(await refusal(ids.ann, ADD, [ids.group, ids.a2, ids.a1, confirmed])).toMatch(REFUSED)
    }
    expect(await refusal(ids.ann, INVITE_OLD, [ids.group, ids.a2, ids.a1])).toMatch(REFUSED)
    await setRule('{}')
    expect(await call(ids.ann, ADD_OLD, [ids.group, ids.a2, ids.a1])).toMatchObject({ status: 'joined' })
  })
  it('is judged before it waits for approval, and an agent awaiting approval counts', async () => {
    await asServer(() => database.query('UPDATE chat.chats SET agent_join_approval = true, creator_user_id = $2 WHERE id = $1', [ids.group, ids.ben]))
    await asServer(() => database.query(`UPDATE chat.chat_members SET role='member' WHERE chat_id=$1`, [ids.group]))
    await asServer(() => database.query(`INSERT INTO chat.chat_members (chat_id,user_id,role) VALUES ($1,$2,'owner')`, [ids.group, ids.ben]))
    expect(await refusal(ids.ann, ADD_OLD, [ids.group, ids.a1, ids.ann])).toMatch(NEEDS_CONFIRMATION)
    expect(await call(ids.ann, ADD, [ids.group, ids.a1, ids.ann, true])).toMatchObject({ status: 'pending_approval' })
    // a1 is not seated, yet it enters on approval: inviting a person now needs the same question.
    await report(ids.ann, ids.a2, true)
    expect(await call(ids.ann, CHECK, [ids.group, [ids.a2], ids.ann])).toMatchObject({ answer: 'confirm', own_agents: [{ id: ids.a1 }] })
  })
  it("counts an agent the person cannot see: another member's, awaiting approval", async () => {
    await seat(ids.cat)
    await asServer(async () => {
      await database.query('UPDATE chat.chats SET agent_join_approval = true, creator_user_id = $2 WHERE id = $1', [ids.group, ids.ben])
      await database.query(`UPDATE chat.chat_members SET role='member' WHERE chat_id=$1`, [ids.group])
      await database.query(`INSERT INTO chat.chat_members (chat_id,user_id,role) VALUES ($1,$2,'owner')`, [ids.group, ids.ben])
    })
    await report(ids.ann, ids.a1, true)
    expect(await call(ids.ann, CHECK, [ids.group, [ids.a1], ids.ann])).toEqual({ answer: 'allow' })
    expect(await call(ids.cat, ADD_OLD, [ids.group, ids.c1, ids.cat])).toMatchObject({ status: 'pending_approval' })
    // identity.users leaves out the rows of agents the caller may not read, without an error.
    expect(await call(ids.ann, '(SELECT count(*)::int FROM identity.users WHERE id = $1)', [ids.c1])).toBe(0)
    expect(await call(ids.ann, CHECK, [ids.group, [ids.a1], ids.ann])).toEqual({ answer: 'confirm', own_agents: [], others_agents: true })
    expect(await refusal(ids.ann, ADD_OLD, [ids.group, ids.a1, ids.ann])).toMatch(NEEDS_CONFIRMATION)
    expect(await call(ids.ann, ADD, [ids.group, ids.a1, ids.ann, true])).toMatchObject({ status: 'pending_approval' })
  })
  it('judges a topic by its source group', async () => {
    await seat(ids.ben)
    const topic = randomUUID()
    await asServer(() => database.query(`INSERT INTO chat.chats (id,kind,name,creator_user_id,source_chat_id) VALUES ($1,'topic','t',$2,$3)`, [topic, ids.ann, ids.group]))
    expect(await refusal(ids.ann, ADD_OLD, [topic, ids.a1, ids.ann])).toMatch(NEEDS_CONFIRMATION)
    expect(await call(ids.ann, ADD, [topic, ids.a1, ids.ann, true])).toMatchObject({ status: 'joined' })
    expect(await seated(ids.a1)).toBe(true)
  })
})

describe('inviting a person', () => {
  it('needs confirmation when an unsandboxed agent is already in, and leaves no invitation behind', async () => {
    await seat(ids.a1)
    expect(await refusal(ids.ann, INVITE_OLD, [ids.group, ids.cat, ids.ann])).toMatch(NEEDS_CONFIRMATION)
    expect(await asServer(async () => (await database.query('SELECT 1 FROM chat.group_invitations WHERE chat_id=$1', [ids.group])).rows)).toEqual([])
    const sent = await call(ids.ann, INVITE, [ids.group, ids.cat, ids.ann, true])
    expect(sent).toMatchObject({ status: 'pending' })
    expect(await call(ids.ann, INVITE_OLD, [ids.group, ids.cat, ids.ann])).toEqual(sent)
  })
  it('counts a pending invitation as somebody else, and an answered one not', async () => {
    expect(await call(ids.ann, INVITE_OLD, [ids.group, ids.cat, ids.ann])).toMatchObject({ status: 'pending' })
    expect(await refusal(ids.ann, ADD_OLD, [ids.group, ids.a1, ids.ann])).toMatch(NEEDS_CONFIRMATION)
    await asServer(() => database.query(`UPDATE chat.group_invitations SET status='rejected' WHERE chat_id=$1`, [ids.group]))
    expect(await call(ids.ann, ADD_OLD, [ids.group, ids.a1, ids.ann])).toMatchObject({ status: 'joined' })
  })
  it('sends an agent to its owner, whatever it passes', async () => {
    await seat(ids.a1)
    await asServer(() => database.query('UPDATE chat.chats SET allow_member_invite=true WHERE id=$1', [ids.group]))
    for (const confirmed of [false, true]) {
      expect(await refusal(ids.ann, INVITE, [ids.group, ids.cat, ids.a1, confirmed])).toMatch(/Your owner has to add them.*invite_confirmation_required/)
    }
  })
  it('is asked when a group is created with an own agent and a friend is invited next', async () => {
    const group = randomUUID()
    await call(ids.ann, 'to_jsonb(chat.create_gugu_group($1,$2,$3,$4::jsonb))', [group, 'new', ids.ann, JSON.stringify([{ user_id: ids.a1 }])])
    expect(await refusal(ids.ann, INVITE_OLD, [group, ids.cat, ids.ann])).toMatch(NEEDS_CONFIRMATION)
    expect(await call(ids.ann, INVITE, [group, ids.cat, ids.ann, true])).toMatchObject({ status: 'pending' })
    expect(await call(ids.ann, CHECK, [null, [ids.a1, ids.cat], ids.ann])).toEqual({ answer: 'confirm', own_agents: [{ id: ids.a1, display_name: 'a1' }], others_agents: false })
    expect(await call(ids.ann, CHECK, [null, [ids.a1, ids.a2], ids.ann])).toEqual({ answer: 'allow' })
  })
})

it('has nothing to judge while a group is created: only the creator\'s own agents may sit in it at once', async () => {
  // Whoever lets a colleague or a friend in here has to judge create_gugu_group too, which has no _v2 for that reason.
  for (const [member, reason] of [[ids.ben, /initial_member_requires_invitation/], [ids.b1, /initial_member_requires_invitation/]] as const) {
    expect(await refusal(ids.ann, 'to_jsonb(chat.create_gugu_group($1,$2,$3,$4::jsonb))', [randomUUID(), 'new', ids.ann, JSON.stringify([{ user_id: ids.a1 }, { user_id: member }])])).toMatch(reason)
  }
})

describe('creating an agent', () => {
  it('is not judged in a group, but naming an existing agent is', async () => {
    await seat(ids.ben)
    expect(await call(ids.ann, PROVISION, [randomUUID(), `d-${ids.ann}`, ids.group])).toMatchObject({ chat_status: 'joined' })
    expect(await refusal(ids.ann, PROVISION, [ids.a1, `d-${ids.ann}`, ids.group])).toMatch(NEEDS_CONFIRMATION)
    expect(await seated(ids.a1)).toBe(false)
  })
  it('answers a repeated creation as before', async () => {
    await seat(ids.ben)
    const agent = randomUUID()
    await call(ids.ann, PROVISION, [agent, `d-${ids.ann}`, ids.group])
    expect(await call(ids.ann, PROVISION, [agent, `d-${ids.ann}`, ids.group])).toMatchObject({ chat_status: 'already_member' })
  })
  it('keeps the older task creation from seating an existing agent', async () => {
    await seat(ids.ben)
    expect(await call(ids.ann, TASKPAGE, [randomUUID(), `d-${ids.ann}`, ids.group])).toMatchObject({ prior_group_state: 'active' })
    expect(await call(ids.ann, TASKPAGE, [ids.a1, `d-${ids.ann}`, ids.group])).toMatchObject({ prior_group_state: 'join_failed:42501' })
    expect(await seated(ids.a1)).toBe(false)
  })
  it('asks about a group bot, and creates none before', async () => {
    await seat(ids.ben)
    const bots = () => asServer(async () => (await database.query('SELECT 1 FROM identity.bot_tokens t JOIN identity.users u ON u.id=t.agent_user_id WHERE u.owner_user_id=$1', [ids.ann])).rows.length)
    expect(await refusal(ids.ann, `(SELECT to_jsonb(b) FROM identity.create_group_bot($1,'bot') b)`, [ids.group])).toMatch(NEEDS_CONFIRMATION)
    expect(await bots()).toBe(0)
    await call(ids.ann, `(SELECT to_jsonb(b) FROM identity.create_group_bot_v2($1,'bot',NULL,true) b)`, [ids.group])
    expect(await bots()).toBe(1)
  })
})

describe('the read-only check', () => {
  it("names the caller's own agents and says only whether there are others'", async () => {
    await seat(ids.ben, ids.b1, ids.a2)
    expect(await call(ids.ann, CHECK, [ids.group, [ids.a1], ids.ann])).toEqual({ answer: 'confirm', others_agents: true,
      own_agents: [{ id: ids.a1, display_name: 'a1' }, { id: ids.a2, display_name: 'a2' }] })
  })
  it('answers for an agent not created yet and for whoever opens a link', async () => {
    expect(await call(ids.ann, CHECK, [ids.group, ['agent'], ids.ann])).toEqual({ answer: 'allow' })
    expect(await call(ids.ann, CHECK, [ids.group, ['*'], ids.ann])).toEqual({ answer: 'allow' })
    await seat(ids.a1)
    expect(await call(ids.ann, CHECK, [ids.group, ['*'], ids.ann])).toMatchObject({ answer: 'confirm' })
    await seat(ids.ben)
    expect(await call(ids.ann, CHECK, [ids.group, ['agent'], ids.ann])).toMatchObject({ answer: 'confirm' })
  })
  it('refuses, never answers, about a group or an agent that is not the caller\'s to add', async () => {
    await seat(ids.ben, ids.b1)
    for (const invitees of [[ids.c1], ['*'], ['agent'], [ids.b1], [ids.ann]]) {
      expect(await refusal(ids.cat, CHECK, [ids.group, invitees, ids.cat])).toMatch(/actor_not_member/)
    }
    expect(await refusal(ids.cat, CHECK, [randomUUID(), ['agent'], ids.cat])).toMatch(/actor_not_member/)
    expect(await refusal(ids.ann, CHECK, [null, [ids.b1], ids.ann])).toMatch(/agent_not_owned/)
    expect(await refusal(ids.ann, CHECK, [ids.group, [ids.c1], ids.ann])).toMatch(/agent_not_owned/)
    expect(await refusal(ids.ann, CHECK, [ids.group, ['agent'], ids.ben])).toMatch(/group_actor_not_authorized/)
    expect(await refusal(ids.ann, CHECK, [ids.group, [], ids.ann])).toMatch(/invitees_required/)
    await asServer(() => database.query('UPDATE chat.chats SET allow_member_invite=false WHERE id=$1', [ids.group]))
    expect(await refusal(ids.ben, CHECK, [ids.group, ['*'], ids.ben])).toMatch(/member_invite_disabled/)
  })
})

describe('a sandbox report', () => {
  const answer = async () => (await call<{ answer: string }>(ids.ann, CHECK, [ids.group, [ids.a1], ids.ann])).answer
  it('that arrives after a later start\'s is dropped, and a repeated one is not', async () => {
    await seat(ids.ben)
    expect(await report(ids.ann, ids.a1, false, 20)).toBe(true)
    expect(await report(ids.ann, ids.a1, true, 10)).toBe(false)
    expect(await answer()).toBe('confirm')
    expect(await report(ids.ann, ids.a1, true, 30)).toBe(true)
    expect(await report(ids.ann, ids.a1, true, 30)).toBe(true)
    expect(await answer()).toBe('allow')
  })
  it('counts only from the computer the agent is on', async () => {
    await seat(ids.ben)
    const moved = `d2-${ids.ann}`
    await asServer(() => database.query(`INSERT INTO identity.gugu_devices (device_id,user_id,label,hostname,platform) VALUES ($1,$2,'second','fixture','darwin')`, [moved, ids.ann]))
    await report(ids.ann, ids.a1, true, 900)
    // The new computer starts the agent, not sandboxed, before the move is recorded; the old one's clock is ahead.
    await report(ids.ann, ids.a1, false, 5, moved)
    expect(await answer()).toBe('allow')
    await asServer(async () => {
      await database.query(`SELECT set_config('identity.agent_adopt_move_agent_id',$1,true)`, [ids.a1])
      await database.query('UPDATE identity.users SET device_id=$2 WHERE id=$1', [ids.a1, moved])
    })
    expect(await answer()).toBe('confirm')
    await report(ids.ann, ids.a1, true, 901)
    expect(await answer()).toBe('confirm')
  })
})

describe('a rule an extension requires (20261225134000_sandbox_rule_required)', () => {
  const extension = (answer: string) => asServer(() => database.query(`CREATE OR REPLACE FUNCTION hooks.sandbox_rule_required(p_user_id text) RETURNS boolean
    LANGUAGE sql STABLE SET search_path TO 'pg_catalog' AS $hook$ SELECT ${answer} $hook$`))
  const REQUIRED = 'identity.sandbox_rule_required()'

  it('holds although the account\'s own switch is off or was never set', async () => {
    await seat(ids.ben, ids.a2)
    await extension(`p_user_id = '${ids.ann}'`)
    for (const config of ['{}', '{"sandbox_rule":false}']) {
      await setRule(config)
      expect(await call(ids.ann, REQUIRED, [])).toBe(true)
      expect(await refusal(ids.ann, ADD_OLD, [ids.group, ids.a1, ids.ann])).toMatch(NEEDS_CONFIRMATION)
      // The agent is judged by its owner's account.
      expect(await refusal(ids.ann, ADD, [ids.group, ids.a1, ids.a2, true])).toMatch(REFUSED)
    }
    await asServer(() => database.query('DELETE FROM identity.user_settings WHERE user_id = $1', [ids.ann]))
    expect(await refusal(ids.ann, ADD_OLD, [ids.group, ids.a1, ids.ann])).toMatch(NEEDS_CONFIRMATION)
    // Another account is not touched by it.
    expect(await call(ids.ben, REQUIRED, [])).toBe(false)
    expect(await call(ids.ben, ADD_OLD, [ids.group, ids.b1, ids.ben])).toMatchObject({ status: 'joined' })
  })
  it('changes nothing when it answers false: the account\'s own switch decides', async () => {
    await seat(ids.ben)
    await extension('false')
    expect(await call(ids.ann, REQUIRED, [])).toBe(false)
    expect(await refusal(ids.ann, ADD_OLD, [ids.group, ids.a1, ids.ann])).toMatch(NEEDS_CONFIRMATION)
    await setRule('{}')
    expect(await call(ids.ann, ADD_OLD, [ids.group, ids.a1, ids.ann])).toMatchObject({ status: 'joined' })
  })
  it.each([
    ['answers nothing', 'NULL::boolean'],
    ['fails', '1 / 0 > 0'],
  ])('asks for confirmation when it %s, and does not claim the rule is required', async (_name, answer) => {
    await seat(ids.ben)
    await setRule('{}')
    await extension(answer)
    expect(await refusal(ids.ann, ADD_OLD, [ids.group, ids.a1, ids.ann])).toMatch(NEEDS_CONFIRMATION)
    expect(await seated(ids.a1)).toBe(false)
    // Fixed words: nothing of the extension's own error reaches the client.
    expect(await refusal(ids.ann, REQUIRED, [])).toBe('sandbox_rule_unreadable')
    expect(await call(ids.ann, ADD, [ids.group, ids.a1, ids.ann, true])).toMatchObject({ status: 'joined' })
  })
})

describe('closed doors', () => {
  it('takes a report only from the agent\'s owner', async () => {
    expect(await refusal(ids.ben, REPORT, [ids.a1, `d-${ids.ben}`, 1, true])).toMatch(/agent_not_owned/)
    expect(await refusal(ids.ann, REPORT, [ids.a1, `d-${ids.ben}`, 1, true])).toMatch(/device_not_owned/)
    expect(await refusal(ids.ann, '(SELECT count(*) FROM identity.agent_sandbox_reports)', [])).toMatch(/permission denied/)
  })
  it('keeps the judging functions away from API roles', async () => {
    const { rows } = await asServer(() => database.query<{ open: string }>(`
      SELECT p.proname || ':' || r.rolname AS open FROM pg_proc p CROSS JOIN pg_roles r
       WHERE r.rolname IN ('anon','authenticated','service_role') AND has_function_privilege(r.oid, p.oid, 'EXECUTE')
         AND p.proname IN ('invite_policy','invite_policy_default','require_invite_policy','has_unsandboxed_agent','unsandboxed_agents','sandbox_rule_on',
           'check_invite_policy_as','report_agent_sandbox','sandbox_rule_required','add_group_agent_v2','request_group_invitation_as_v2','create_group_bot_v2')
       ORDER BY 1`))
    expect(rows.map((row) => row.open)).toEqual(['add_group_agent_v2:authenticated', 'check_invite_policy_as:authenticated',
      'create_group_bot_v2:authenticated', 'report_agent_sandbox:authenticated', 'request_group_invitation_as_v2:authenticated',
      'sandbox_rule_required:authenticated'])
  })
  it('stops an addition when an extension answers something else', async () => {
    for (const answer of ['NULL::text', "'maybe'"]) {
      await asServer(() => database.query(`CREATE OR REPLACE FUNCTION hooks.invite_policy(p_chat_id text, p_actor text, p_invitees text[]) RETURNS text
        LANGUAGE sql STABLE SET search_path TO 'pg_catalog' AS $$ SELECT ${answer} $$`))
      expect(await refusal(ids.ann, ADD, [ids.group, ids.a1, ids.ann, true])).toMatch(/must answer allow, confirm or refuse/)
    }
  })
})

it('judges the second of two simultaneous additions with the first one in', async () => {
  const [one, two] = [new Client({ connectionString: url }), new Client({ connectionString: url })]
  await Promise.all([one.connect(), two.connect()])
  const made = await seed(one)
  try {
    await one.query('BEGIN')
    await two.query('BEGIN')
    // Alone, each is harmless: a person into a group without agents, an own agent into a group without other people.
    expect(await call(made.ann, INVITE_OLD, [made.group, made.cat, made.ann], one)).toMatchObject({ status: 'pending' })
    const second = call(made.ann, ADD_OLD, [made.group, made.a1, made.ann], two).then(() => 'joined', (error: Error) => error.message)
    await expect.poll(async () => (await one.query(`SELECT 1 FROM (SELECT pg_stat_clear_snapshot()) fresh, pg_stat_activity WHERE wait_event_type='Lock' AND query LIKE '%add_group_agent(%'`)).rows.length).toBe(1)
    await one.query('COMMIT')
    expect(await second).toMatch(NEEDS_CONFIRMATION)
  } finally {
    await one.query('ROLLBACK')
    await two.query('ROLLBACK')
    await one.query('DELETE FROM chat.chats WHERE id=$1', [made.group])
    await one.query('DELETE FROM identity.users WHERE owner_user_id = ANY($1)', [[made.ann, made.ben, made.cat]])
    await one.query('DELETE FROM auth.users WHERE id = ANY($1::uuid[])', [[made.ann, made.ben, made.cat]])
    await one.query('DELETE FROM identity.users WHERE id = ANY($1)', [[made.ann, made.ben, made.cat]])
    await Promise.all([one.end(), two.end()])
  }
})
