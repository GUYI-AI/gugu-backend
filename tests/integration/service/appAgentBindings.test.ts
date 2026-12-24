import { randomUUID } from 'node:crypto'
import pg from 'pg'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'

let db: pg.Client
let owner: string, stranger: string, agent: string, other: string, foreign: string, device: string
const url = process.env.GUGU_INTEGRATION_DATABASE_URL ?? ''

async function as<T>(user: string, action: () => Promise<T>): Promise<T> {
  await db.query("SELECT set_config('request.jwt.claims',$1,true)", [JSON.stringify({ sub: user, role: 'authenticated' })])
  await db.query('SET LOCAL ROLE authenticated')
  try { return await action() } finally { await db.query('RESET ROLE').catch(() => undefined) }
}
async function failure(action: () => Promise<unknown>, pattern: RegExp) {
  await db.query('SAVEPOINT expected_failure')
  try { await expect(action()).rejects.toThrow(pattern) } finally { await db.query('ROLLBACK TO SAVEPOINT expected_failure') }
}
const bind = (user: string, app: string, agentId: string) => as(user, () => db.query('SELECT identity.bind_app_agent($1,$2)',[app,agentId]))
const unbind = (user: string, app: string) => as(user, () => db.query('SELECT identity.unbind_app_agent($1)',[app]))
const mine = (user: string, app: string) => as(user, async () => (await db.query('SELECT * FROM identity.my_app_agent($1)',[app])).rows)
const isOwner = (assistant: string) => as(owner, async () => (await db.query<{ ok: boolean }>('SELECT identity.assistant_panel_is_owner($1,$2) AS ok',[assistant,owner])).rows[0]!.ok)

beforeAll(async () => {
  if (!['127.0.0.1','localhost','[::1]'].includes(new URL(url).hostname)) throw new Error('Binding tests require a disposable loopback database')
  db = new pg.Client({ connectionString: url }); await db.connect()
})
afterAll(async () => { await db?.end() })
beforeEach(async () => {
  await db.query('BEGIN')
  owner = randomUUID(); stranger = randomUUID(); agent = randomUUID(); other = randomUUID(); foreign = randomUUID()
  device = `binding-${randomUUID()}`
  for (const id of [owner,stranger]) {
    await db.query(`INSERT INTO auth.users(id,instance_id,aud,role,email,raw_app_meta_data,raw_user_meta_data,
      confirmation_token,recovery_token,email_change_token_new,email_change,created_at,updated_at)
      VALUES($1,'00000000-0000-0000-0000-000000000000','authenticated','authenticated',$2,'{"provider":"email","providers":["email"]}','{}','','','','',now(),now())`,[id,`${id}@binding.invalid`])
    await db.query("INSERT INTO identity.users(id,type,display_name) VALUES($1,'human','Binding fixture') ON CONFLICT DO NOTHING",[id])
  }
  await db.query("INSERT INTO identity.gugu_devices(device_id,user_id,label,hostname,platform) VALUES($1,$2,'fixture','fixture','linux')",[device,owner])
  for (const [id,ownedBy] of [[agent,owner],[other,owner],[foreign,stranger]]) {
    await db.query("INSERT INTO identity.users(id,type,display_name,owner_user_id,device_id) VALUES($1,'agent','Binding agent',$2,$3)",[id,ownedBy,device])
  }
})
afterEach(async () => { await db.query('ROLLBACK') })

describe('account-level App agent bindings', () => {
  it('binds, rebinds and unbinds an own agent, and the assistant guards follow the binding', async () => {
    expect(await isOwner(agent)).toBe(false)
    await bind(owner,'fixture-app',agent)
    expect(await mine(owner,'fixture-app')).toEqual([{ agent_user_id: agent,device_id: device }])
    expect(await isOwner(agent)).toBe(true)
    await bind(owner,'fixture-app',other)
    expect(await isOwner(agent)).toBe(false)
    expect(await isOwner(other)).toBe(true)
    await unbind(owner,'fixture-app')
    expect(await mine(owner,'fixture-app')).toEqual([])
    expect(await isOwner(other)).toBe(false)
  })

  it('refuses agents of other accounts and hides bindings from other accounts', async () => {
    await failure(() => bind(owner,'fixture-app',foreign),/not available/)
    await bind(owner,'fixture-app',agent)
    expect(await mine(stranger,'fixture-app')).toEqual([])
    expect((await as(stranger,() => db.query('SELECT * FROM identity.app_agent_bindings'))).rows).toEqual([])
    await failure(() => as(stranger,() => db.query("INSERT INTO identity.app_agent_bindings(owner_user_id,app_id,agent_user_id) VALUES($1,'x',$2)",[stranger,foreign])),/permission denied/)
    const anon = (await db.query<{ allowed: boolean }>("SELECT has_function_privilege('anon','identity.bind_app_agent(text,text)','EXECUTE') AS allowed")).rows[0]!
    expect(anon.allowed).toBe(false)
  })

  it('a removed agent is no longer the App agent', async () => {
    await bind(owner,'fixture-app',agent)
    await as(owner,() => db.query('SELECT identity.remove_owned_agent($1)',[agent]))
    expect(await mine(owner,'fixture-app')).toEqual([])
  })

  it('refuses new assistant claims while the same bound identity can retry', async () => {
    const retired = /助理已下线，不再开放认领/
    await failure(() => bind(owner,'gugu-assistant',agent),retired)
    const member = { provision_id: randomUUID(), member_key: 'assistant', display_name: 'Fixture', agent_type: 'claude-code',
      inherit_memory: false, history_import_required: false }
    const op = randomUUID()
    await failure(() => as(owner,() => db.query('SELECT identity.start_agent_provision_operation($1,$2,$3)',[
      op, device, JSON.stringify({ kind: 'single', members: [member] }),
    ])),retired)
    expect((await db.query('SELECT id FROM identity.agent_provision_operations WHERE id=$1',[op])).rows).toEqual([])
    await assistantProvision(agent,'completed')
    await bind(owner,'gugu-assistant',agent)
    await failure(() => bind(owner,'gugu-assistant',other),retired)
    expect(await mine(owner,'gugu-assistant')).toEqual([{agent_user_id: agent, device_id: device}])
  })

  it('an assistant set up through the provision marker is bound to the assistant App', async () => {
    const operation = randomUUID(), chat = randomUUID()
    await db.query("INSERT INTO chat.chats(id,kind,creator_user_id) VALUES($1,'dm',$2)",[chat,owner])
    await db.query("INSERT INTO identity.agent_provision_operations(id,owner_user_id,device_id,kind,payload_hash,blueprint,phase) VALUES($1,$2,$3,'single','fixture','{}','completed')",[operation,owner,device])
    await db.query(`INSERT INTO identity.agent_provisions(id,owner_user_id,operation_id,member_key,device_id,display_name,agent_type,
      inherit_memory,history_import_required,payload_hash,agent_user_id,provisioned_agent_user_id,dm_chat_id,phase)
      VALUES($1,$2,$3,'assistant',$4,'Binding agent','claude-code',false,false,'fixture',$5::text,$5::text::uuid,$6,'completed')`,[randomUUID(),owner,operation,device,other,chat])
    expect(await mine(owner,'gugu-assistant')).toEqual([{ agent_user_id: other,device_id: device }])
    await db.query("UPDATE identity.agent_provisions SET phase='cancelled' WHERE agent_user_id=$1",[other])
    expect(await mine(owner,'gugu-assistant')).toEqual([])
  })
})

// The provision's own steps, as identity.prepare_agent_provision and its terminal settle move them: the first create sets
// agent_user_id with phase awaiting_terminal; a failed member retried with the same agent (RETRY-REUSE) only moves phase.
async function assistantProvision(agentId: string, phase: string): Promise<string> {
  const operation = randomUUID(), chat = randomUUID(), id = randomUUID()
  await db.query("INSERT INTO chat.chats(id,kind,creator_user_id) VALUES($1,'dm',$2)",[chat,owner])
  await db.query("INSERT INTO identity.agent_provision_operations(id,owner_user_id,device_id,kind,payload_hash,blueprint,phase) VALUES($1,$2,$3,'single','fixture','{}','provisioning_members')",[operation,owner,device])
  await db.query(`INSERT INTO identity.agent_provisions(id,owner_user_id,operation_id,member_key,device_id,display_name,agent_type,
    inherit_memory,history_import_required,payload_hash,agent_user_id,provisioned_agent_user_id,dm_chat_id,phase)
    VALUES($1,$2,$3,'assistant',$4,'Binding agent','claude-code',false,false,'fixture',$5::text,$5::text::uuid,$6,$7)`,[id,owner,operation,device,agentId,chat,phase])
  return id
}
const movePhase = (id: string, phase: string) => db.query('UPDATE identity.agent_provisions SET phase=$2 WHERE id=$1',[id,phase])
/** The panel writes' own entry check (an internal helper with no API grant): as the owner's request, without the API role. */
const panelLock = async (assistant: string) => {
  await db.query("SELECT set_config('request.jwt.claims',$1,true)", [JSON.stringify({ sub: owner, role: 'authenticated' })])
  return db.query('SELECT identity.assistant_panel_lock($1)',[assistant])
}

describe('an assistant provision retried after failing', () => {
  it('a member that failed and was retried with the same agent is the assistant again, and its panel is writable', async () => {
    const provision = await assistantProvision(agent,'awaiting_terminal')
    expect(await mine(owner,'gugu-assistant')).toEqual([{ agent_user_id: agent,device_id: device }])
    await movePhase(provision,'failed')
    expect(await mine(owner,'gugu-assistant')).toEqual([])
    await failure(() => panelLock(agent),/not available/)
    for (const phase of ['preparing','awaiting_terminal','ready']) await movePhase(provision,phase)
    expect(await mine(owner,'gugu-assistant')).toEqual([{ agent_user_id: agent,device_id: device }])
    expect(await isOwner(agent)).toBe(true)
    await panelLock(agent)
  })
})
