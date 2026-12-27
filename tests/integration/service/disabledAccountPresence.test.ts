// 20261226180800_disabled_account_agent_presence: the agent of a disabled account is offline, both to a window already
// open (the value pushed when its computer goes) and to a fresh read.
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
/** The computer's lease runs out, and the change is fanned out as the device-presence-fanout job does it. */
async function computerGoes() {
  await db.query("UPDATE identity.gugu_devices SET status='offline', updated_at=clock_timestamp() WHERE device_id=$1", [device])
  await db.query('CALL identity.drain_device_presence(60, 50)')
  await expect.poll(async () => (await db.query('SELECT 1 FROM identity.pending_device_presence WHERE device_id=$1', [device])).rows.length, { timeout: 20_000 }).toBe(0)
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
