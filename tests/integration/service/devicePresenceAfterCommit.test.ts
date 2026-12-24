/**
 * A device change records only that the device changed; identity.drain_device_presence, run by the
 * device-presence-fanout pg_cron job, fans presence out to viewers after commit. The device write therefore holds
 * no viewer's revision head, the revision a viewer gets is the one the trigger used to stage, and a failed drain
 * leaves the change queued.
 */
import { randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'
import { afterAll, beforeAll, expect, it } from 'vitest'
import { BEGIN_READING_REVISIONS } from '../../support/revisionTransaction'

interface Client {
  connect(): Promise<void>
  end(): Promise<void>
  query<T = Record<string, unknown>>(sql: string, values?: unknown[]): Promise<{ rows: T[] }>
}
const { Client: PgClient } = createRequire(import.meta.url)('pg') as { Client: new (config: { connectionString: string }) => Client }
const url = process.env.GUGU_INTEGRATION_DATABASE_URL ?? ''
const clients: Client[] = []
let db: Client
async function connect(): Promise<Client> {
  const c = new PgClient({ connectionString: url })
  await c.connect()
  await c.query("SET statement_timeout='30s'")
  clients.push(c)
  return c
}

// Revision heads are locked in user-id order; the viewer's comes first, so a drain waiting on it holds no other head.
const [viewer, owner] = [randomUUID(), randomUUID()].sort()
const outsider = randomUUID(), chat = randomUUID()
const device = `presence-after-commit-${randomUUID()}`
const agents = Array.from({ length: 3 }, randomUUID).sort()

beforeAll(async () => {
  const parsed = new URL(url)
  if (!['postgres:', 'postgresql:'].includes(parsed.protocol) || !['127.0.0.1', 'localhost', '[::1]'].includes(parsed.hostname)) {
    throw new Error('devicePresenceAfterCommit requires disposable loopback PostgreSQL')
  }
  db = await connect()
  for (const id of [owner, viewer, outsider]) await db.query('INSERT INTO auth.users(id,email) VALUES($1,$2)', [id, `${id}@presence-after-commit.example.test`])
  await db.query("INSERT INTO identity.gugu_devices(device_id,user_id,label,hostname,platform,status) VALUES($1,$2,'After commit','isolated','linux','online')", [device, owner])
  for (const agent of agents) {
    await db.query("INSERT INTO identity.users(id,type,display_name,owner_user_id,device_id,desired_status) VALUES($1,'agent','After commit agent',$2,$3,'online')", [agent, owner, device])
  }
  await db.query("INSERT INTO chat.chats(id,kind,name,creator_user_id) VALUES($1,'group','After commit',$2)", [chat, owner])
  for (const id of [owner, viewer, ...agents]) await db.query('INSERT INTO chat.chat_members(chat_id,user_id,role) VALUES($1,$2,$3)', [chat, id, id === owner ? 'owner' : 'member'])
})
afterAll(async () => {
  await setFanoutJob(true).catch(() => undefined)
  await Promise.all(clients.map(c => c.end()))
})

// Presence reaches viewers as agent_presence_changed on their user topic, one event per drain transaction (up to 50
// agents) naming the agents it fanned out with their values as of commit.
type Edge = { id: string; user_id: string; agents: string[] }
const edges = async (c: Client = db) => (await c.query<Edge>(`SELECT id::text, split_part(topic, ':', 3) AS user_id,
  ARRAY(SELECT jsonb_array_elements_text(payload->'agent_user_ids')) AS agents
  FROM realtime.messages WHERE event='agent_presence_changed' AND payload->'agent_user_ids' ?| $1::text[]
  ORDER BY id`, [agents])).rows
/** viewer:agent pairs named by the edges that are not in `before`. */
const named = (all: Edge[], before: Set<string>) => all.filter(edge => !before.has(edge.id))
  .flatMap(edge => edge.agents.filter(agent => agents.includes(agent)).map(agent => `${edge.user_id}:${agent}`))
const ids = async () => new Set((await edges()).map(edge => edge.id))
const queued = async (c: Client = db) => Number((await c.query<{ n: string }>(
  'SELECT count(*) AS n FROM identity.pending_device_presence WHERE device_id=$1', [device])).rows[0]!.n)
const flip = (c: Client, status: string) => c.query('UPDATE identity.gugu_devices SET status=$2 WHERE device_id=$1', [device, status])
async function setFanoutJob(active: boolean) {
  await db.query("SELECT cron.alter_job(jobid, active => $1) FROM cron.job WHERE jobname='device-presence-fanout'", [active])
  if (active) return
  // A run that started before the switch may still be draining.
  const deadline = Date.now() + 15_000
  while ((await db.query(`SELECT 1 FROM pg_stat_activity WHERE pid<>pg_backend_pid() AND query LIKE 'CALL identity.drain_device_presence%' AND state='active'`)).rows.length) {
    if (Date.now() > deadline) throw new Error('A presence drain is still running')
    await new Promise(resolve => setTimeout(resolve, 100))
  }
}
/** What a viewer should get for each agent: today's payload, built from the state at fan-out time. */
async function expected() {
  const { rows } = await db.query<{ id: string; payload: { presence: Record<string, unknown> } }>(
    'SELECT id,identity.build_agent_presence_payload(id) AS payload FROM unnest($1::text[]) id', [agents])
  return Object.fromEntries(rows.map(row => [row.id, row.payload.presence]))
}

it('a device change tells no viewer in its own transaction', async () => {
  await db.query(BEGIN_READING_REVISIONS)
  try {
    const before = (await edges()).length
    await flip(db, 'offline')
    expect(await edges()).toHaveLength(before)
    expect(await queued()).toBe(1)
  } finally { await db.query('ROLLBACK') }
})

it("a device change commits while a viewer's revision head is held", async () => {
  await setFanoutJob(false)
  const control = await connect()
  try {
    await db.query("INSERT INTO chat.account_revision_heads(user_id) VALUES($1) ON CONFLICT (user_id) DO NOTHING", [viewer])
    await control.query('BEGIN')
    await control.query('SELECT 1 FROM chat.account_revision_heads WHERE user_id=$1 FOR UPDATE', [viewer])
    await db.query("SET lock_timeout='500ms'")
    await flip(db, 'offline')
    await flip(db, 'online')
    expect(await queued()).toBe(2)
  } finally {
    await db.query('RESET lock_timeout')
    await control.query('ROLLBACK').catch(() => undefined)
    await db.query('DELETE FROM identity.pending_device_presence WHERE device_id=$1', [device])
    await setFanoutJob(true)
  }
})

it('the fan-out job tells each viewer about each agent, and the value read is the new one', async () => {
  const before = await ids()
  await flip(db, 'offline')
  const deadline = Date.now() + 20_000
  while (await queued() > 0) {
    if (Date.now() > deadline) throw new Error('device-presence-fanout did not drain the change')
    await new Promise(resolve => setTimeout(resolve, 250))
  }
  expect(named(await edges(), before).sort()).toEqual(
    [owner, viewer].flatMap(user => agents.map(agent => `${user}:${agent}`)).sort())
  const presence = await expected()
  for (const agent of agents) expect(presence[agent]).toMatchObject({ device_status: 'offline' })
  // Not through the account log (S1c).
  expect((await db.query<{ n: string }>("SELECT count(*) AS n FROM chat.account_revisions WHERE event='presence_changed' AND resource_key->>'agent_user_id'=ANY($1::text[])", [agents])).rows[0]!.n).toBe('0')
})

it('a failed drain leaves the change queued, and the next drain sends only the final state', async () => {
  await setFanoutJob(false)
  const control = await connect(), drainer = await connect()
  try {
    await flip(db, 'online')
    expect(await queued()).toBe(1)
    // Staging is blocked: the drain cannot fan out the first batch.
    await control.query('BEGIN')
    await control.query('LOCK TABLE chat.pending_user_revisions IN SHARE MODE')
    await drainer.query("SET lock_timeout='500ms'")
    await expect(drainer.query('CALL identity.drain_device_presence(60, 50)')).rejects.toMatchObject({ code: '55P03' })
    await control.query('ROLLBACK')
    expect(await queued()).toBe(1)

    // Two more changes before the next run collapse into one fan-out of the latest state.
    await flip(db, 'offline')
    await flip(db, 'online')
    expect(await queued()).toBe(3)
    const before = await ids()
    await drainer.query('RESET lock_timeout')
    await drainer.query('CALL identity.drain_device_presence(60, 50)')
    expect(await queued()).toBe(0)
    expect(named(await edges(), before)).toHaveLength(2 * agents.length)
    const presence = await expected()
    for (const agent of agents) expect(presence[agent]).toMatchObject({ device_status: 'online' })
  } finally {
    await control.query('ROLLBACK').catch(() => undefined)
    await setFanoutJob(true)
  }
})

it('a change committed while a drain is under way stays queued, and the next drain sends the newest state', async () => {
  await setFanoutJob(false)
  const control = await connect(), drainer = await connect(), flipper = await connect()
  try {
    await flip(db, 'offline')
    // One agent per batch; the first batch waits on staging while the device flips back. The flip stages its own
    // device_changed row, so it waits on the same lock and commits beside the drain once it is released.
    await control.query('BEGIN')
    await control.query('LOCK TABLE chat.pending_user_revisions IN SHARE MODE')
    const drainerPid = (await drainer.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0]!.pid
    // A 1-second budget: held past it, the run finishes this device and stops, leaving the newer change queued.
    const draining = drainer.query('CALL identity.drain_device_presence(1, 1)')
    const deadline = Date.now() + 10_000
    while (!(await db.query("SELECT 1 FROM pg_stat_activity WHERE pid=$1 AND wait_event_type='Lock'", [drainerPid])).rows.length) {
      if (Date.now() > deadline) throw new Error('The drain never reached staging')
      await new Promise(resolve => setTimeout(resolve, 50))
    }
    const flipping = flip(flipper, 'online')
    await new Promise(resolve => setTimeout(resolve, 1200))
    await control.query('ROLLBACK')
    await Promise.all([draining, flipping])
    expect(await queued()).toBe(1)

    await drainer.query('CALL identity.drain_device_presence(60, 50)')
    expect(await queued()).toBe(0)
    const told = new Set(named(await edges(), new Set()))
    for (const user of [owner, viewer]) for (const agent of agents) expect(told.has(`${user}:${agent}`)).toBe(true)
    const presence = await expected()
    for (const agent of agents) expect(presence[agent]).toMatchObject({ device_status: 'online' })
  } finally {
    await control.query('ROLLBACK').catch(() => undefined)
    await setFanoutJob(true)
  }
})
