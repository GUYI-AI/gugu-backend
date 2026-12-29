import { randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

/**
 * Device writes and message inserts share one lock order: device rows, then account revision heads.
 * Each case pins the formerly inverted interleaving with a lock held by a control session, so the
 * pre-fix order deadlocks deterministically (40P01) instead of racing. A device status change no longer reaches
 * viewer heads at all: its presence fan-out runs after commit (identity.drain_device_presence), and since S1c it is a
 * realtime agent_presence_changed per viewer, never an account revision.
 */
interface Client {
  connect(): Promise<void>
  end(): Promise<void>
  query<T = Record<string, unknown>>(sql: string, values?: unknown[]): Promise<{ rows: T[] }>
}
const { Client: PgClient } = createRequire(import.meta.url)('pg') as { Client: new (config: { connectionString: string }) => Client }
const url = process.env.GUGU_INTEGRATION_DATABASE_URL ?? process.env.GUGU_DATABASE_URL ?? ''
const clients: Client[] = []
let db: Client
async function connect(): Promise<Client> {
  const c = new PgClient({ connectionString: url })
  await c.connect()
  await c.query("SET statement_timeout='15s'")
  clients.push(c)
  return c
}
beforeAll(async () => {
  const parsed = new URL(url)
  if (!['postgres:', 'postgresql:'].includes(parsed.protocol) || !['localhost', '127.0.0.1', '[::1]'].includes(parsed.hostname)) {
    throw new Error('deviceRevisionLockOrder requires disposable loopback PostgreSQL')
  }
  db = await connect()
})
afterAll(async () => { await Promise.all(clients.map(c => c.end())) })

type Outcome = null | { code?: string; message: string }
const settle = (p: Promise<unknown>): Promise<Outcome> => p.then(() => null, (e: Error & { code?: string }) => ({ code: e.code, message: e.message }))
const pid = async (c: Client) => (await c.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0]!.pid
async function blocked(waiter: number, blocker?: number): Promise<void> {
  const deadline = Date.now() + 5000
  do {
    const { rows } = await db.query<{ by: number[] }>('SELECT pg_blocking_pids($1::integer) AS by', [waiter])
    if (blocker === undefined ? rows[0]!.by.length > 0 : rows[0]!.by.includes(blocker)) return
    await new Promise(resolve => setTimeout(resolve, 10))
  } while (Date.now() < deadline)
  throw new Error(`RIG-FAIL: backend ${waiter} never waited${blocker === undefined ? '' : ` on ${blocker}`}`)
}
async function as<T>(c: Client, user: string, body: () => Promise<T>): Promise<T> {
  await c.query('BEGIN')
  try {
    await c.query("SELECT set_config('request.jwt.claims',$1,true)", [JSON.stringify({ sub: user, role: 'authenticated' })])
    await c.query('SET LOCAL ROLE authenticated')
    const result = await body()
    await c.query('COMMIT')
    return result
  } catch (error) { await c.query('ROLLBACK'); throw error }
}

interface Fixture { humans: string[]; agents: string[]; devices: string[]; chats: string[] }
async function fixture(body: (f: Fixture) => Promise<void>): Promise<void> {
  const f: Fixture = { humans: [], agents: [], devices: [], chats: [] }
  try { await body(f) } finally {
    await db.query('DELETE FROM chat.chats WHERE id=ANY($1::text[])', [f.chats])
    await db.query('DELETE FROM identity.gugu_device_commands WHERE device_id=ANY($1::text[])', [f.devices])
    await db.query('DELETE FROM identity.agent_runtime_states WHERE agent_user_id=ANY($1::text[])', [f.agents])
    await db.query('DELETE FROM identity.users WHERE id=ANY($1::text[])', [f.agents])
    await db.query('DELETE FROM identity.gugu_devices WHERE device_id=ANY($1::text[])', [f.devices])
    await db.query('DELETE FROM auth.users WHERE id=ANY($1::uuid[])', [f.humans])
    await db.query('DELETE FROM identity.users WHERE id=ANY($1::text[])', [f.humans])
    await db.query('DELETE FROM chat.account_revision_heads WHERE user_id=ANY($1::text[])', [[...f.humans, ...f.agents]])
  }
}
async function human(f: Fixture, id = randomUUID()): Promise<string> {
  f.humans.push(id)
  await db.query('INSERT INTO auth.users(id,email) VALUES ($1::uuid,$2)', [id, `lock-order-${id}@example.test`])
  await db.query("INSERT INTO identity.users(id,type,display_name) VALUES ($1,'human','lock order') ON CONFLICT (id) DO NOTHING", [id])
  return id
}
async function device(f: Fixture, owner: string): Promise<string> {
  const id = `lock-order-${randomUUID()}`
  f.devices.push(id)
  await db.query(`INSERT INTO identity.gugu_devices(device_id,user_id,label,hostname,platform,status,capabilities)
    VALUES ($1,$2,'lock order','isolated','linux','online','{"runtimes":["codex"],"host_runtime_capability":1}')`, [id, owner])
  return id
}
async function agent(f: Fixture, owner: string, host: string): Promise<string> {
  const id = randomUUID()
  f.agents.push(id)
  await db.query("INSERT INTO identity.users(id,type,display_name,owner_user_id,device_id) VALUES ($1,'agent','lock order agent',$2,$3)", [id, owner, host])
  return id
}
/** The first member is the group's human owner. */
async function group(f: Fixture, members: string[]): Promise<string> {
  const id = randomUUID()
  f.chats.push(id)
  await db.query("INSERT INTO chat.chats(id,kind,name,creator_user_id) VALUES ($1,'group','lock order',$2)", [id, members[0]])
  await db.query("INSERT INTO chat.chat_members(chat_id,user_id,role) SELECT $1,u,CASE WHEN u=$2 THEN 'owner' ELSE 'member' END FROM unnest($3::text[]) u", [id, members[0], members])
  return id
}
/** Existing heads: initializing one would add a foreign-key lock on the user row and move the pause. */
async function heads(users: string[]): Promise<void> {
  await db.query('INSERT INTO chat.account_revision_heads(user_id) SELECT unnest($1::text[]) ON CONFLICT DO NOTHING', [users])
}
const revision = async (user: string) =>
  Number((await db.query<{ revision: string }>('SELECT revision FROM chat.account_revision_heads WHERE user_id=$1', [user])).rows[0]?.revision ?? 0)

/** The legacy registration upsert: PostgREST on_conflict=device_id sets every column, device_id included. */
const REGISTER = `INSERT INTO identity.gugu_devices(device_id,user_id,label,hostname,platform,status,capabilities,machine_id,last_seen_at,updated_at)
  VALUES ($1,$2,'lock order','isolated','linux','online',$3::jsonb,'machine-'||$1,now(),now())
  ON CONFLICT (device_id) DO UPDATE SET device_id=EXCLUDED.device_id,user_id=EXCLUDED.user_id,label=EXCLUDED.label,
    hostname=EXCLUDED.hostname,platform=EXCLUDED.platform,status=EXCLUDED.status,capabilities=EXCLUDED.capabilities,
    machine_id=EXCLUDED.machine_id,last_seen_at=EXCLUDED.last_seen_at,updated_at=EXCLUDED.updated_at`

describe('device and account-revision lock order', () => {
  for (const first of ['register', 'send'] as const) for (const reserve of [false, true]) {
    it(`registers an existing device alongside a send (${first} first, reserve=${reserve})`, async () => fixture(async f => {
      const owner = await human(f), other = await human(f)
      const host = randomUUID()
      f.devices.push(host)
      const input = {
        device_id: host, machine_id: randomUUID(), tier: 'beta', platform: 'linux',
        label: 'Registration', hostname: 'fixture', capabilities: { host_kind: 'desktop', terminals: [], runtimes: [] },
      }
      const register = (c: Client, reserveOnly: boolean) =>
        c.query<{ device: string }>("SELECT identity.register_gugu_device($1::jsonb)->>'device_id' AS device",
          [JSON.stringify({ ...input, reserve_only: reserveOnly })])
      await as(db, owner, () => register(db, false))
      const hosted = await agent(f, owner, host), chat = await group(f, [owner, other, hosted])
      const sender = await connect(), writer = await connect(), id = randomUUID()
      const send = () => sender.query(
        "INSERT INTO chat.messages(id,chat_id,sender_user_id,to_user_ids,content) VALUES ($1,$2,$3,$4,'registered')",
        [id, chat, other, [hosted]])
      try {
        for (const c of [sender, writer]) await c.query("BEGIN; SET LOCAL lock_timeout='2s'")
        await writer.query("SELECT set_config('request.jwt.claims',$1,true)", [JSON.stringify({ sub: owner, role: 'authenticated' })])
        await writer.query('SET LOCAL ROLE authenticated')
        if (first === 'send') await send()
        expect((await register(writer, reserve)).rows).toEqual([{ device: host }])
        if (first === 'register') {
          // Registration must still exclude another writer or deletion, including for a reservation.
          await expect(db.query('SELECT 1 FROM identity.gugu_devices WHERE device_id=$1 FOR UPDATE NOWAIT', [host]))
            .rejects.toMatchObject({ code: '55P03' })
          await send()
          await sender.query('COMMIT')
          await writer.query('COMMIT')
        } else {
          await writer.query('COMMIT')
          await sender.query('COMMIT')
        }
        expect((await db.query("SELECT device_id FROM identity.gugu_device_commands WHERE payload->>'message_id'=$1", [id])).rows)
          .toEqual([{ device_id: host }])
      } finally {
        await sender.query('ROLLBACK')
        await writer.query('ROLLBACK')
      }
    }))
  }

  it('commits a registration upsert and a message that wakes an agent on that device', async () => fixture(async f => {
    const owner = await human(f), other = await human(f), host = await device(f, owner)
    const hosted = await agent(f, owner, host), chat = await group(f, [owner, other, hosted])
    await heads([owner, other, hosted])
    const control = await connect(), sender = await connect(), register = await connect()
    const [pc, ps, pr] = await Promise.all([pid(control), pid(sender), pid(register)])
    const before = await revision(owner), message = randomUUID()
    // Pause the message after its member heads are locked and before its agent.deliver command: recording
    // the wake takes FOR KEY SHARE on the agent's user row, which the control session holds exclusively.
    await control.query('BEGIN')
    await control.query('SELECT 1 FROM identity.users WHERE id=$1 FOR UPDATE', [hosted])
    const sent = settle(sender.query(`INSERT INTO chat.messages(id,chat_id,sender_user_id,to_user_ids,content,content_type)
      VALUES ($1,$2,$3,$4,'please look','text')`, [message, chat, other, [hosted]]))
    try {
      await blocked(ps, pc)
      const registered = settle(as(register, owner, () => register.query(REGISTER, [host, owner, '{"runtimes":["codex","claude"],"host_runtime_capability":1}'])))
      await blocked(pr, ps)
      await control.query('ROLLBACK')
      expect(await Promise.all([sent, registered])).toEqual([null, null])
    } finally { await control.query('ROLLBACK') }
    const { rows: commands } = await db.query<{ type: string; agent: string }>(
      "SELECT type, payload->>'agent_user_id' AS agent FROM identity.gugu_device_commands WHERE device_id=$1 AND payload->>'message_id'=$2", [host, message])
    expect(commands).toEqual([{ type: 'agent.deliver', agent: hosted }])
    expect((await db.query('SELECT capabilities->$2 AS runtimes FROM identity.gugu_devices WHERE device_id=$1', [host, 'runtimes'])).rows)
      .toEqual([{ runtimes: ['codex', 'claude'] }])
    // The device change advanced the owner's head; the message goes on the conversation channel, not the account log
    // (20261214022700).
    expect(await revision(owner)).toBeGreaterThanOrEqual(before + 1)
  }))

  it('commits a device status change without waiting on its agents\' viewers, and presence advances no viewer head', async () => fixture(async f => {
    const owner = await human(f), [low, high] = [randomUUID(), randomUUID()].sort()
    await human(f, low); await human(f, high)
    const elsewhere = await human(f), host = await device(f, owner)
    const first = await agent(f, owner, host), second = await agent(f, owner, host)
    await group(f, [high, first])
    await group(f, [low, second])
    const watched = await agent(f, elsewhere, await device(f, elsewhere))
    await group(f, [low, high, watched])
    await heads([owner, low, high, elsewhere])
    const control = await connect(), writer = await connect(), runtime = await connect()
    const before = await Promise.all([owner, low, high].map(revision))
    await control.query('BEGIN')
    await control.query('SELECT 1 FROM chat.account_revision_heads WHERE user_id=$1 FOR NO KEY UPDATE', [high])
    try {
      // The device write only queues its presence fan-out (identity.drain_device_presence runs it after commit).
      await writer.query("SET lock_timeout='2s'")
      expect(await settle(as(writer, owner, () => writer.query("UPDATE identity.gugu_devices SET status='offline' WHERE device_id=$1", [host])))).toBeNull()
      // A presence report does not wait on a viewer's head either: presence is not in the account log (S1c).
      await runtime.query("SET lock_timeout='2s'")
      expect(await settle(as(runtime, elsewhere, () => runtime.query('SELECT identity.set_agent_runtime_state($1,NULL,$2)', [watched, 'running'])))).toBeNull()
    } finally { await control.query('ROLLBACK') }
    expect((await db.query('SELECT status FROM identity.gugu_devices WHERE device_id=$1', [host])).rows).toEqual([{ status: 'offline' }])
    const deadline = Date.now() + 20_000
    while ((await db.query('SELECT 1 FROM identity.pending_device_presence WHERE device_id=$1', [host])).rows.length) {
      if (Date.now() > deadline) throw new Error('device-presence-fanout did not drain the device')
      await new Promise(resolve => setTimeout(resolve, 250))
    }
    const after = await Promise.all([owner, low, high].map(revision))
    // The owner's head moved for the device row itself; the viewers heard about presence only on their topic.
    expect(after[0]).toBeGreaterThan(before[0]!)
    expect(after.slice(1)).toEqual(before.slice(1))
  }))

  it('a presence fan-out tells exactly the agent\'s viewers and advances no account', async () => fixture(async f => {
    const owner = await human(f), friend = await human(f), member = await human(f), stranger = await human(f)
    const host = await device(f, owner), watched = await agent(f, owner, host), peer = await agent(f, owner, host)
    await group(f, [member, watched, peer])
    const [a, b] = [watched, friend].sort()
    await db.query('INSERT INTO identity.friendships(user_a_id,user_b_id) VALUES ($1,$2)', [a, b])
    // Any chat a friendship opens is cleaned up with the fixture.
    f.chats.push(...(await db.query<{ id: string }>('SELECT chat_id AS id FROM chat.chat_members WHERE user_id=ANY($1::text[]) AND chat_id<>ALL($2::text[])', [[watched, friend], f.chats])).rows.map(r => r.id))
    const candidates = [owner, friend, member, stranger]
    await heads(candidates)
    const before = await Promise.all(candidates.map(revision))
    await db.query('SELECT identity.fan_agent_presence_to_viewers($1, identity.build_agent_presence_payload($1))', [watched])
    expect(await Promise.all(candidates.map(revision))).toEqual(before)
    const told = (await db.query<{ user_id: string }>(`SELECT DISTINCT split_part(topic, ':', 3) AS user_id FROM realtime.messages
      WHERE event = 'agent_presence_changed' AND payload->'agent_user_ids' ? $1`, [watched])).rows.map(r => r.user_id).sort()
    expect(told).toEqual([owner, friend, member].sort())
  }))

  it('locks agent devices before any other BEFORE INSERT trigger on messages runs', async () => {
    // tgtype bit 2 = BEFORE, bit 4 = INSERT; such triggers fire in name order.
    const { rows } = await db.query<{ tgname: string }>(`SELECT tgname FROM pg_trigger
      WHERE tgrelid='chat.messages'::regclass AND NOT tgisinternal AND tgtype & 2 = 2 AND tgtype & 4 = 4 ORDER BY tgname COLLATE "C"`)
    expect(rows[0]?.tgname).toBe('messages_a_lock_agent_devices')
  })
})
