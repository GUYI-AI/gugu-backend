// The agent of a disabled account is offline, both to a window already open (20261226182000: the value pushed when its
// computer goes; 20261226182500: a value pushed when the account is disabled or enabled) and to a fresh read.
import { randomUUID } from 'node:crypto'
import pg from 'pg'
import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from 'vitest'
import { rewindLaterReleases } from '../../support/opsRollback'

type Presence = Record<string, unknown>
const url = new URL(process.env.GUGU_INTEGRATION_DATABASE_URL ?? '')
let db: pg.Client
let owner: string, viewer: string, agent: string, device: string
beforeAll(async () => {
  if (!['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) throw Error('disabledAccountPresence requires disposable loopback PostgreSQL')
  db = new pg.Client({ connectionString: url.href }); await db.connect()
})
afterAll(async () => { await db?.end() })
beforeEach(async () => {
  ;[owner, viewer, agent] = [randomUUID(), randomUUID(), randomUUID()]
  device = `disabled-presence-${randomUUID()}`
  await db.query("INSERT INTO auth.users(id,email) SELECT id::uuid, id || '@disabled-presence.invalid' FROM unnest($1::text[]) id", [[owner, viewer]])
  await db.query("INSERT INTO identity.gugu_devices(device_id,user_id,label,hostname,platform,status) VALUES($1,$2,'Disabled presence','isolated','linux','online')", [device, owner])
  await db.query("INSERT INTO identity.users(id,type,display_name,owner_user_id,device_id,desired_status) VALUES($1,'agent','Disabled presence',$2,$3,'online')", [agent, owner, device])
  const chat = randomUUID()
  await db.query("INSERT INTO chat.chats(id,kind,name,creator_user_id) VALUES($1,'group','Disabled presence',$2)", [chat, owner])
  for (const id of [owner, viewer, agent]) await db.query('INSERT INTO chat.chat_members(chat_id,user_id,role) VALUES($1,$2,$3)', [chat, id, id === owner ? 'owner' : 'member'])
})
// The pushed value needs committed writes (the drain runs transactions of its own), so each case takes its rows away.
afterEach(async () => {
  await db.query('ROLLBACK')
  await db.query('DELETE FROM chat.chats WHERE creator_user_id=$1', [owner])
  await db.query('DELETE FROM identity.users WHERE id=$1', [agent])
  await db.query('DELETE FROM identity.gugu_devices WHERE device_id=$1', [device])
  await db.query('DELETE FROM auth.users WHERE id=ANY($1::uuid[])', [[owner, viewer]])
})

const disable = () => db.query("UPDATE auth.users SET banned_until=now() + interval '1 day' WHERE id=$1", [owner])
const enable = () => db.query('UPDATE auth.users SET banned_until=NULL WHERE id=$1', [owner])
const working = () => db.query(`INSERT INTO identity.agent_runtime_states(agent_user_id,runtime_status,activity_status,agent_status,agent_status_detail)
  VALUES($1,'online','running','working','running')`, [agent])
async function read(): Promise<Presence> {
  await db.query('BEGIN')
  try {
    await db.query("SELECT set_config('request.jwt.claims',$1,true)", [JSON.stringify({ sub: viewer, role: 'authenticated' })])
    await db.query('SET LOCAL ROLE authenticated')
    return (await db.query('SELECT identity.get_agent_presence_batch(ARRAY[$1]) AS b', [agent])).rows[0].b.results[agent].presence
  } finally { await db.query('ROLLBACK') }
}
/** What the viewer's open windows were told, newest last. */
const pushed = async () => (await db.query<{ value: { presence: Presence } }>(
  `SELECT payload->'presences'->$2 AS value FROM realtime.messages
    WHERE event='agent_presence_changed' AND topic=$1 AND payload->'agent_user_ids' ? $2 ORDER BY inserted_at, id`,
  [`gugu:user:${viewer}:events`, agent])).rows.map(row => row.value.presence)
const queued = async () => (await db.query('SELECT 1 FROM identity.pending_device_presence WHERE device_id=$1', [device])).rows.length
/** What the device-presence-fanout job does with a queued computer, waited for. */
async function fanOut() {
  await db.query('CALL identity.drain_device_presence(60, 50)')
  await expect.poll(queued, { timeout: 20_000 }).toBe(0)
}
/** The computer's lease runs out. */
async function computerGoes() {
  await db.query("UPDATE identity.gugu_devices SET status='offline', updated_at=clock_timestamp() WHERE device_id=$1", [device])
  await fanOut()
}

it('tells an open window that a disabled account’s agent went offline when its computer did', async () => {
  await working()
  const held = await read()
  expect(held).toMatchObject({ device_status: 'online', agent_status: 'working' })
  await disable()
  await computerGoes()
  const told = (await pushed()).at(-1)!
  expect(told).toMatchObject({ account_status: 'active', device_status: 'offline', activity_status: 'idle', agent_status: null })
  // A client keeps a value only when it is not older than the one it holds.
  expect(Date.parse(told.updated_at as string)).toBeGreaterThanOrEqual(Date.parse(held.updated_at as string))
  expect(told).toEqual(await read())
})

it('reads offline from the moment the account is disabled, and as the computer says once it is enabled again', async () => {
  await working()
  await disable()
  expect(await read()).toMatchObject({ device_status: 'offline', runtime_status: 'offline', activity_status: 'idle', agent_status: null, agent_status_detail: null })
  await enable()
  expect(await read()).toMatchObject({ device_status: 'online', runtime_status: 'online', activity_status: 'running', agent_status: 'working' })
})

it('tells an open window when the account is disabled, and again when it is enabled', async () => {
  await working()
  const held = await read()
  const before = (await pushed()).length
  await disable()
  await fanOut()
  const offline = (await pushed()).slice(before)
  expect(offline).toEqual([await read()])
  expect(offline[0]).toMatchObject({ device_status: 'offline', runtime_status: 'offline', activity_status: 'idle', agent_status: null })
  // Newer than the value the window holds, by the order a client keeps.
  expect(offline[0]!.presence_revision as number).toBeGreaterThan(held.presence_revision as number)
  await enable()
  await fanOut()
  const online = (await pushed()).slice(before + 1)
  expect(online).toEqual([await read()])
  expect(online[0]).toMatchObject({ device_status: 'online', runtime_status: 'online', agent_status: 'working' })
})

it('tells an open window when the account is deleted', async () => {
  await working()
  const before = (await pushed()).length
  await db.query('UPDATE auth.users SET deleted_at=now() WHERE id=$1', [owner])
  await fanOut()
  expect((await pushed()).slice(before)).toEqual([expect.objectContaining({ device_status: 'offline', agent_status: null })])
})

it('pushes nothing when the account stays as usable as it was', async () => {
  await working()
  await disable()
  await fanOut()
  const before = (await pushed()).length
  await db.query("UPDATE auth.users SET banned_until=now() + interval '2 days' WHERE id=$1", [owner])
  await db.query("UPDATE auth.users SET banned_until=now() + interval '3 days', deleted_at=NULL WHERE id=$1", [owner])
  expect(await queued()).toBe(0)
  expect((await pushed()).length).toBe(before)
})

it('tells an open window when a ban that had already lapsed is cleared', async () => {
  await working()
  await db.query("UPDATE auth.users SET banned_until=now() - interval '1 minute' WHERE id=$1", [owner])
  const before = (await pushed()).length
  await enable()
  await fanOut()
  expect((await pushed()).slice(before)).toEqual([await read()])
})

// The sign-in server disables the account in one transaction with a deadline: an account may have thousands of agents.
it('only queues each computer, once, in the transaction that disables the account', async () => {
  const more = [randomUUID(), randomUUID()]
  await db.query('BEGIN')
  await db.query("INSERT INTO identity.users(id,type,display_name,owner_user_id,device_id,desired_status) SELECT id,'agent','Disabled presence',$2,$3,'online' FROM unnest($1::text[]) id", [more, owner, device])
  await db.query('SET CONSTRAINTS ALL IMMEDIATE')
  await db.query('SET CONSTRAINTS ALL DEFERRED')
  const [before, waiting] = [(await pushed()).length, await queued()]
  await disable()
  await db.query('SET CONSTRAINTS ALL IMMEDIATE')
  expect((await pushed()).length).toBe(before)
  expect(await queued()).toBe(waiting + 1)
})

it('stops pushing on a disable once rolled back', async () => {
  const installed = async () => (await db.query<{ trigger: boolean; fn: string | null }>(`SELECT
    EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid='auth.users'::regclass AND tgname='agents_presence_account_access') AS trigger,
    to_regprocedure('identity.account_agents_presence_changed()')::text AS fn`)).rows[0]
  await db.query('BEGIN')
  expect(await installed()).toEqual({ trigger: true, fn: 'identity.account_agents_presence_changed()' })
  await rewindLaterReleases(db, { through: 'rollback-disabled-account-presence-push.sql' })
  expect(await installed()).toEqual({ trigger: false, fn: null })
})

it('rolls back to the definitions and grants before it', async () => {
  const definitions = async () => (await db.query(`SELECT pg_get_functiondef('identity.build_agent_presence_payload(text)'::regprocedure) AS build,
    pg_get_functiondef('identity.get_agent_presence_batch(text[])'::regprocedure) AS batch,
    (SELECT array_agg(proacl::text ORDER BY proname) FROM pg_proc WHERE oid IN ('identity.build_agent_presence_payload(text)'::regprocedure,
      'identity.get_agent_presence_batch(text[])'::regprocedure)) AS grants,
    to_regprocedure('identity.agent_presence_reach(jsonb)')::text AS reach`)).rows[0]
  await db.query('BEGIN')
  const installed = await definitions()
  await rewindLaterReleases(db, { through: 'rollback-disabled-account-agent-presence.sql' })
  const before = await definitions()
  expect(before.build).toContain('identity.user_is_live(u.id)')
  expect(before.build + before.batch).not.toContain('agent_presence_reach')
  expect(before.reach).toBeNull()
  expect(before.grants).toEqual(installed.grants)
})
