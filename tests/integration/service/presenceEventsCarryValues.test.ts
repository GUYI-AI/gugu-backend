import { randomUUID } from 'node:crypto'
import pg from 'pg'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'

/**
 * 20261214151000: agent_presence_changed carries each named agent's value, the item identity.get_agent_presence_batch
 * gives that viewer, built once at commit; at most 50 agents an event. Each test runs in a transaction that is rolled
 * back; this file runs in the serial group (the rollback replaces chat.flush_pending_user_revisions).
 */
type Presence = { status: string; presence?: Record<string, unknown> }
type Event = { topic: string; payload: { agent_user_ids: string[]; presences: Record<string, Presence> }; bytes: number }
let db: pg.Client
beforeAll(async () => {
  const url = new URL(process.env.GUGU_INTEGRATION_DATABASE_URL ?? '')
  if (!['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) throw Error('presenceEventsCarryValues requires disposable loopback PostgreSQL')
  db = new pg.Client({ connectionString: url.href }); await db.connect()
})
beforeEach(async () => { await db.query('BEGIN'); await db.query("SET LOCAL statement_timeout='30s'") })
afterEach(async () => { await db.query('ROLLBACK') })
afterAll(async () => { await db?.end() })

/** An owner with `agents` agents on one device, the first ten in a group with a second person (a group has a seat
 * limit; the owner sees them all); an outsider shares nothing. */
async function world(agents = 1) {
  const [owner, peer, outsider] = [randomUUID(), randomUUID(), randomUUID()]
  await db.query("INSERT INTO auth.users(id,email) SELECT id::uuid, id || '@presence-values.invalid' FROM unnest($1::text[]) id", [[owner, peer, outsider]])
  await db.query("INSERT INTO identity.users(id,type,display_name) SELECT id,'human','presence values' FROM unnest($1::text[]) id ON CONFLICT (id) DO NOTHING", [[owner, peer, outsider]])
  const device = `presence-values-${randomUUID()}`
  await db.query("INSERT INTO identity.gugu_devices(device_id,user_id,label,hostname,platform,status) VALUES ($1,$2,'presence values','isolated','linux','online')", [device, owner])
  const ids = Array.from({ length: agents }, randomUUID)
  await db.query("INSERT INTO identity.users(id,type,display_name,owner_user_id,device_id,desired_status) SELECT id,'agent','presence values',$2,$3,'online' FROM unnest($1::text[]) id", [ids, owner, device])
  const g = randomUUID()
  await db.query("INSERT INTO chat.chats(id,kind,name,creator_user_id) VALUES ($1,'group','presence values',$2)", [g, owner])
  await db.query("INSERT INTO chat.chat_members(chat_id,user_id,role) SELECT $1, id, CASE WHEN id=$2 THEN 'owner' ELSE 'member' END FROM unnest($3::text[]) id", [g, owner, [owner, peer, ...ids.slice(0, 10)]])
  await db.query('SET CONSTRAINTS ALL IMMEDIATE')
  await db.query("DELETE FROM realtime.messages WHERE event='agent_presence_changed' AND topic = ANY($1)", [[owner, peer, outsider].map(topic)])
  await db.query('SET CONSTRAINTS ALL DEFERRED')
  return { owner, peer, outsider, agents: ids }
}
const topic = (user: string) => `gugu:user:${user}:events`
/** Every agent fans out its presence, as a state change does, in one transaction that then commits (flush now). */
async function change(agents: string[]) {
  await db.query('SELECT identity.fan_agent_presence_to_viewers(a) FROM unnest($1::text[]) a', [agents])
  // Flush as a commit does, then defer again: left immediate, every later staged row would flush on its own.
  await db.query('SET CONSTRAINTS ALL IMMEDIATE')
  await db.query('SET CONSTRAINTS ALL DEFERRED')
}
async function events(user: string): Promise<Event[]> {
  return (await db.query<Event>(`SELECT topic, payload - 'id' AS payload, octet_length((payload - 'id')::text) AS bytes
    FROM realtime.messages WHERE event='agent_presence_changed' AND topic=$1 ORDER BY inserted_at, id`, [topic(user)])).rows
}
async function batchAs(user: string, agents: string[]): Promise<Record<string, Presence>> {
  await db.query("SELECT set_config('request.jwt.claims',$1,true)", [JSON.stringify({ sub: user, role: 'authenticated' })])
  await db.query('SET LOCAL ROLE authenticated')
  try {
    return (await db.query('SELECT identity.get_agent_presence_batch($1::text[]) AS b', [agents])).rows[0].b.results
  } finally { await db.query('RESET ROLE') }
}

describe('agent_presence_changed carries the values', () => {
  it('names each agent with the item get_agent_presence_batch gives that viewer; an outsider gets nothing', async () => {
    const w = await world(2)
    await db.query("SELECT set_config('request.jwt.claims',$1,true)", [JSON.stringify({ sub: w.owner, role: 'authenticated' })])
    await db.query('SET LOCAL ROLE authenticated')
    await db.query("SELECT identity.set_agent_runtime_state(p_agent_user_id=>$1,p_runtime_status=>'online',p_activity_status=>'running',p_agent_status=>'working',p_agent_status_detail=>'running')", [w.agents[0]])
    await db.query('RESET ROLE')
    await change(w.agents)
    for (const viewer of [w.owner, w.peer]) {
      const [event, ...rest] = await events(viewer)
      expect(rest).toEqual([])
      expect(Object.keys(event!.payload).sort()).toEqual(['agent_user_ids', 'presences'])
      expect(Object.keys(event!.payload.presences).sort()).toEqual([...event!.payload.agent_user_ids].sort())
      expect([...event!.payload.agent_user_ids].sort()).toEqual([...w.agents].sort())
      // Equal here: a read observing the same inputs and revision, right after the flush with no intervening change.
      expect(event!.payload.presences).toEqual(await batchAs(viewer, w.agents))
      expect(event!.payload.presences[w.agents[0]!]!.presence).toMatchObject({ agent_status: 'working', agent_status_detail: 'running' })
    }
    expect(await events(w.outsider)).toEqual([])
  })

  it('stages runtime and desired-state edges without building a value before the flush', async () => {
    const w = await world()
    const agent = w.agents[0]!
    await db.query("SET LOCAL track_functions = 'pl'")
    const builds = async () => Number((await db.query(`
      SELECT calls FROM pg_stat_xact_user_functions
      WHERE funcid = 'identity.build_agent_presence_payload(text)'::regprocedure`)).rows[0]?.calls ?? 0)
    const start = await builds()
    await db.query("SELECT set_config('request.jwt.claims',$1,true)", [JSON.stringify({ sub: w.owner, role: 'authenticated' })])
    await db.query('SET LOCAL ROLE authenticated')
    await db.query("SELECT identity.set_agent_runtime_state(p_agent_user_id=>$1,p_runtime_status=>'online',p_activity_status=>'running')", [agent])
    await db.query("SELECT identity.set_agent_desired_status($1, 'offline')", [agent])
    await db.query('RESET ROLE')
    expect(await builds()).toBe(start)
    expect(await events(w.owner)).toHaveLength(0)
    await db.query('SET CONSTRAINTS ALL IMMEDIATE')
    expect(await builds()).toBeGreaterThan(start)
    const published = await events(w.owner)
    expect(published).toHaveLength(1)
    expect(published[0]!.payload.presences).toEqual(await batchAs(w.owner, [agent]))
    expect(published[0]!.payload.presences[agent]!.presence!.desired_status).toBe('offline')
  })

  it('ignores missing and human subjects, but still notifies the viewers of a tombstone', async () => {
    const w = await world()
    const removed = randomUUID()
    await db.query(`INSERT INTO identity.agent_lifecycle_tombstones
      (agent_user_id, owner_user_id, display_name, agent_created_at, presence_viewer_user_ids, contact_viewer_user_ids)
      VALUES ($1, $2, 'former agent', now(), ARRAY[$2,$3]::text[], ARRAY[$2]::text[])`, [removed, w.owner, w.peer])
    await change([randomUUID(), w.owner, w.peer, removed])
    for (const user of [w.owner, w.peer]) {
      const published = await events(user)
      expect(published).toHaveLength(1)
      expect(published[0]!.payload.agent_user_ids).toEqual([removed])
      expect(published[0]!.payload.presences).toEqual(await batchAs(user, [removed]))
      expect(published[0]!.payload.presences[removed]!.presence!.account_status).toBe('removed')
    }
    expect(await events(w.outsider)).toHaveLength(0)
  })

  it('a value is what the agent is at commit, not at the change that fanned it out', async () => {
    const w = await world()
    await db.query('SELECT identity.fan_agent_presence_to_viewers($1)', [w.agents[0]])
    await db.query("UPDATE identity.users SET desired_status='offline' WHERE id=$1", [w.agents[0]])
    await db.query('SET CONSTRAINTS ALL IMMEDIATE')
    const owner = (await events(w.owner)).map(e => e.payload.presences[w.agents[0]!]!.presence!.desired_status)
    expect(owner.at(-1)).toBe('offline')
    // Equal here: a read observing the same inputs and revision, right after the flush with no intervening change.
    expect((await events(w.owner)).at(-1)!.payload.presences).toEqual(await batchAs(w.owner, w.agents))
  })

  it('an agent gone by commit is named with not_found', async () => {
    const w = await world()
    const [agent] = w.agents
    await db.query('SELECT identity.fan_agent_presence_to_viewers($1)', [agent])
    await db.query('DELETE FROM chat.chat_members WHERE user_id=$1', [agent])
    await db.query('DELETE FROM identity.users WHERE id=$1', [agent])
    await db.query('SET CONSTRAINTS ALL IMMEDIATE')
    const named = (await events(w.owner)).filter(e => e.payload.agent_user_ids.includes(agent!))
    expect(named.length).toBeGreaterThan(0)
    for (const e of named) {
      expect(Object.keys(e.payload.presences).sort()).toEqual([...e.payload.agent_user_ids].sort())
      expect(e.payload.presences[agent!]).toEqual({ status: 'not_found' })
    }
  })

  it('more than 50 agents go as several events of at most 50, each with its own agents', async () => {
    const w = await world(120)
    await change(w.agents)
    for (const [viewer, seen] of [[w.owner, w.agents], [w.peer, w.agents.slice(0, 10)]] as const) {
      const all = await events(viewer)
      expect(all.map(e => e.payload.agent_user_ids.length).sort((a, b) => b - a)).toEqual(viewer === w.owner ? [50, 50, 20] : [10])
      for (const e of all) expect(Object.keys(e.payload.presences).sort()).toEqual([...e.payload.agent_user_ids].sort())
      expect(all.flatMap(e => e.payload.agent_user_ids).sort()).toEqual([...seen].sort())
      const values = Object.assign({}, ...all.map(e => e.payload.presences))
      for (let i = 0; i < seen.length; i += 100) {
        const part = seen.slice(i, i + 100)
        // Equal here: a read observing the same inputs and revision, right after the flush with no intervening change.
        expect(Object.fromEntries(part.map(a => [a, values[a]]))).toEqual(await batchAs(viewer, part))
      }
      // Sizes, for the record: a full event and the bytes per agent.
      console.log(`presence event bytes: ${all.map(e => e.bytes).join(', ')}; one agent ≈ ${Math.round(all[0]!.bytes / all[0]!.payload.agent_user_ids.length)}`)
      for (const e of all) expect(e.bytes).toBeLessThan(60_000)
    }
  })

  it('a viewer’s pending row names the agent only: the value is no longer copied per viewer', async () => {
    const w = await world()
    await db.query('SELECT identity.fan_agent_presence_to_viewers($1)', [w.agents[0]])
    const { rows } = await db.query("SELECT user_id, resource_key FROM chat.pending_user_revisions WHERE transaction_id=pg_current_xact_id() AND event='presence_changed' ORDER BY user_id", [])
    expect(rows).toEqual([w.owner, w.peer].sort().map(user_id => ({ user_id, resource_key: { agent_user_id: w.agents[0] } })))
  })
})

describe('presence_revision orders published edges', () => {
  it('is 0 before an agent’s first change, then rises with every published change; a read right after the flush carries it', async () => {
    const w = await world()
    const [agent] = w.agents
    const read = async () => (await batchAs(w.owner, w.agents))[agent!]!.presence!.presence_revision as number
    expect(await read()).toBe(0)
    const seen: number[] = []
    for (const status of ['offline', 'online', 'offline']) {
      // One transaction gives its events one inserted_at: clear the earlier ones to read this change's.
      await db.query("DELETE FROM realtime.messages WHERE event='agent_presence_changed' AND topic=$1", [topic(w.owner)])
      await db.query('UPDATE identity.users SET desired_status=$2 WHERE id=$1', [agent, status])
      await change(w.agents)
      const [event, ...rest] = await events(w.owner)
      expect(rest).toEqual([])
      const value = event!.payload.presences[agent!]!.presence!
      expect(value.desired_status).toBe(status)
      expect(await read()).toBe(value.presence_revision)
      seen.push(value.presence_revision as number)
    }
    expect(seen[0]).toBeGreaterThan(0)
    expect(seen).toEqual([...seen].sort((a, b) => a - b))
    expect(new Set(seen).size).toBe(3)
  })
})

describe('quiet writes draw no number', () => {
  it('two writes of quiet fields only: no event, the same number, and a read that shows each new value', async () => {
    const w = await world()
    const [agent] = w.agents
    const write = async (actions: string[]) => {
      await db.query("SELECT set_config('request.jwt.claims',$1,true)", [JSON.stringify({ sub: w.owner, role: 'authenticated' })])
      await db.query('SET LOCAL ROLE authenticated')
      await db.query("SELECT identity.set_agent_runtime_state(p_agent_user_id=>$1,p_runtime_status=>'online',p_activity_status=>'running',p_agent_status=>'working',p_agent_status_detail=>'running',p_recent_actions=>$2::text[])", [agent, actions])
      await db.query('RESET ROLE')
      await db.query('SET CONSTRAINTS ALL IMMEDIATE')
      await db.query('SET CONSTRAINTS ALL DEFERRED')
    }
    const read = async () => (await batchAs(w.owner, w.agents))[agent!]!.presence!
    await write([])
    const edge = (await events(w.owner)).at(-1)!.payload.presences[agent!]!.presence!
    await db.query("DELETE FROM realtime.messages WHERE event='agent_presence_changed' AND topic=$1", [topic(w.owner)])
    for (const actions of [['Read'], ['Edit']]) {
      await write(actions)
      expect(await events(w.owner)).toEqual([])
      const value = await read()
      expect(value.presence_revision).toBe(edge.presence_revision)
      expect(value.recent_actions).toEqual(actions)
    }
  })
})

/** A committed owner, device and agent for cases that need several connections; drop() removes them. */
async function committedAgent(c: pg.Client) {
  const owner = randomUUID(), agent = randomUUID(), device = `presence-record-${randomUUID()}`
  await c.query('INSERT INTO auth.users(id,email) VALUES ($1::uuid,$2)', [owner, `${owner}@presence-record.invalid`])
  await c.query("INSERT INTO identity.users(id,type,display_name) VALUES ($1,'human','presence record') ON CONFLICT (id) DO NOTHING", [owner])
  await c.query("INSERT INTO identity.gugu_devices(device_id,user_id,label,hostname,platform,status) VALUES ($1,$2,'record','isolated','linux','online')", [device, owner])
  await c.query("INSERT INTO identity.users(id,type,display_name,owner_user_id,device_id,desired_status) VALUES ($1,'agent','presence record',$2,$3,'online')", [agent, owner, device])
  const as = async (client: pg.Client) => {
    await client.query("SELECT set_config('request.jwt.claims',$1,true)", [JSON.stringify({ sub: owner, role: 'authenticated' })])
    await client.query('SET LOCAL ROLE authenticated')
  }
  // A read as the owner: in its own transaction, or (open) inside the caller's.
  const read = async (client: pg.Client, open = false) => {
    if (!open) await client.query('BEGIN')
    await as(client)
    try { return (await client.query('SELECT identity.get_agent_presence_batch(ARRAY[$1]) AS b', [agent])).rows[0].b.results[agent].presence }
    finally { await client.query(open ? 'RESET ROLE' : 'ROLLBACK') }
  }
  const pushed = async () => Number((await c.query("SELECT count(*) AS n FROM realtime.messages WHERE event='agent_presence_changed' AND topic=$1", [topic(owner)])).rows[0].n)
  const drop = async () => {
    await c.query('DELETE FROM realtime.messages WHERE topic=$1', [topic(owner)])
    for (const sql of ['DELETE FROM identity.agent_runtime_states WHERE agent_user_id=$1',
      'DELETE FROM identity.agent_presence_revisions WHERE agent_user_id=$1', 'DELETE FROM identity.users WHERE id=$1']) await c.query(sql, [agent])
    await c.query('DELETE FROM identity.gugu_devices WHERE device_id=$1', [device])
    await c.query('DELETE FROM auth.users WHERE id=$1::uuid', [owner])
    await c.query('DELETE FROM chat.account_revision_heads WHERE user_id=$1', [owner])
  }
  return { owner, agent, device, as, read, pushed, drop }
}
const RUNTIME = `SELECT identity.set_agent_runtime_state(p_agent_user_id=>$1,p_runtime_status=>'online',p_activity_status=>'running',
  p_agent_status=>'working',p_agent_status_detail=>'running',p_last_seen_at=>$2::timestamptz,p_recent_actions=>$3::text[],p_last_action_at=>$4::timestamptz)`

// The number proves MVCC visibility (the answer's snapshot includes the commit that published it, or later), nothing
// about fields. These record what it does not promise; the writers' behaviour is unchanged by 20261214151000.
describe('what presence_revision does not promise', () => {
  const url = () => process.env.GUGU_INTEGRATION_DATABASE_URL!
  it('two answers with one number have no order: a snapshot held open and a new read differ', async () => {
    const [c, held, writer] = [0, 1, 2].map(() => new pg.Client({ connectionString: url() }))
    for (const client of [c, held, writer]) await client.connect()
    const f = await committedAgent(c)
    try {
      await writer.query('BEGIN'); await f.as(writer)
      await writer.query(RUNTIME, [f.agent, '2026-12-14T00:00:10Z', ['Read'], '2026-12-14T00:00:10Z']); await writer.query('COMMIT')
      await held.query('BEGIN ISOLATION LEVEL REPEATABLE READ')
      const before = await f.read(held, true)
      expect(before.presence_revision).toBeGreaterThan(0)
      await writer.query('BEGIN'); await f.as(writer)
      await writer.query(RUNTIME, [f.agent, '2026-12-14T00:00:20Z', ['Edit'], '2026-12-14T00:00:20Z']); await writer.query('COMMIT')
      const again = await f.read(held, true), fresh = await f.read(c)
      await held.query('COMMIT')
      expect([again.presence_revision, fresh.presence_revision]).toEqual([before.presence_revision, before.presence_revision])
      expect([again.recent_actions, fresh.recent_actions]).toEqual([['Read'], ['Edit']])
    } finally {
      for (const client of [held, writer]) await client.query('ROLLBACK').catch(() => undefined)
      await f.drop(); for (const client of [c, held, writer]) await client.end()
    }
  })

  it('a runtime report with an equal last_seen_at writes back an earlier action: the same number, no event', async () => {
    const [c, writer] = [0, 1].map(() => new pg.Client({ connectionString: url() }))
    for (const client of [c, writer]) await client.connect()
    const f = await committedAgent(c)
    const write = async (actions: string[], at: string) => {
      await writer.query('BEGIN'); await f.as(writer)
      await writer.query(RUNTIME, [f.agent, '2026-12-14T00:00:30Z', actions, at]); await writer.query('COMMIT')
    }
    try {
      await write(['Edit'], '2026-12-14T00:00:20Z')
      const [edge, events] = [await f.read(c), await f.pushed()]
      expect(edge.presence_revision).toBeGreaterThan(0)
      expect([edge.recent_actions, Date.parse(edge.last_action_at)]).toEqual([['Edit'], Date.parse('2026-12-14T00:00:20Z')])
      expect(Date.parse(edge.runtime_last_seen_at)).toBe(Date.parse('2026-12-14T00:00:30Z'))
      await write(['Read'], '2026-12-14T00:00:19Z')
      const after = await f.read(c)
      expect([after.presence_revision, await f.pushed()]).toEqual([edge.presence_revision, events])
      expect([after.recent_actions, Date.parse(after.last_action_at)]).toEqual([['Read'], Date.parse('2026-12-14T00:00:19Z')])
      // The runtime observation time did not move: the fence let an equal last_seen_at through.
      expect(after.runtime_last_seen_at).toBe(edge.runtime_last_seen_at)
    } finally {
      await writer.query('ROLLBACK').catch(() => undefined)
      await f.drop(); for (const client of [c, writer]) await client.end()
    }
  })

  it('of two device heartbeats the later commit leaves the earlier time: the same number, no event', async () => {
    const [c, a, b] = [0, 1, 2].map(() => new pg.Client({ connectionString: url() }))
    for (const client of [c, a, b]) await client.connect()
    const f = await committedAgent(c)
    const beat = 'UPDATE identity.gugu_devices SET last_seen_at=clock_timestamp() WHERE device_id=$1'
    try {
      await b.query('BEGIN'); await f.as(b); await b.query(RUNTIME, [f.agent, '2026-12-14T00:00:40Z', [], '2026-12-14T00:00:40Z']); await b.query('COMMIT')
      const [edge, events] = [await f.read(c), await f.pushed()]
      expect(edge.presence_revision).toBeGreaterThan(0)
      // A begins first (its lease is stamped with now(), its start); B begins later and commits first; then A.
      await a.query('BEGIN'); await f.as(a); await a.query('SELECT now()')
      await new Promise(resolve => setTimeout(resolve, 20))
      await b.query('BEGIN'); await f.as(b); await b.query(beat, [f.device]); await b.query('COMMIT')
      const afterB = await f.read(c)
      await a.query(beat, [f.device]); await a.query('COMMIT')
      const afterA = await f.read(c)
      expect([afterB.presence_revision, afterA.presence_revision, await f.pushed()]).toEqual([edge.presence_revision, edge.presence_revision, events])
      expect(Date.parse(afterA.device_last_seen_at)).toBeLessThan(Date.parse(afterB.device_last_seen_at))
    } finally {
      for (const client of [a, b]) await client.query('ROLLBACK').catch(() => undefined)
      await f.drop(); for (const client of [c, a, b]) await client.end()
    }
  })
})

describe('presence_revision follows commit order across transactions', () => {
  it('the later committer has the larger number and its own value; a read between the commits sees one commit whole', async () => {
    const url = process.env.GUGU_INTEGRATION_DATABASE_URL!
    const [a, b, c] = [0, 1, 2].map(() => new pg.Client({ connectionString: url }))
    for (const client of [a, b, c]) await client.connect()
    const owner = randomUUID(), agent = randomUUID(), device = `presence-order-${randomUUID()}`
    const asOwner = async (client: pg.Client) => {
      await client.query('BEGIN')
      await client.query("SELECT set_config('request.jwt.claims',$1,true)", [JSON.stringify({ sub: owner, role: 'authenticated' })])
      await client.query('SET LOCAL ROLE authenticated')
      await client.query('SELECT now()')
    }
    const read = async () => {
      await asOwner(c)
      try { return (await c.query('SELECT identity.get_agent_presence_batch(ARRAY[$1]) AS b', [agent])).rows[0].b.results[agent] }
      finally { await c.query('ROLLBACK') }
    }
    const pushed = async () => (await c.query<{ id: string; p: Presence }>(`SELECT id::text, payload->'presences'->$2 AS p
      FROM realtime.messages WHERE event='agent_presence_changed' AND topic=$1 AND payload->'agent_user_ids' ? $2`, [topic(owner), agent])).rows
    try {
      await c.query('INSERT INTO auth.users(id,email) VALUES ($1::uuid,$2)', [owner, `${owner}@presence-order.invalid`])
      await c.query("INSERT INTO identity.users(id,type,display_name) VALUES ($1,'human','presence order') ON CONFLICT (id) DO NOTHING", [owner])
      await c.query("INSERT INTO identity.gugu_devices(device_id,user_id,label,hostname,platform,status) VALUES ($1,$2,'order','isolated','linux','online')", [device, owner])
      await c.query("INSERT INTO identity.users(id,type,display_name,owner_user_id,device_id,desired_status) VALUES ($1,'agent','presence order',$2,$3,'online')", [agent, owner, device])
      // A begins first and writes the runtime state; B begins later, changes the desired status and commits first.
      await asOwner(a)
      await a.query("SELECT identity.set_agent_runtime_state(p_agent_user_id=>$1,p_runtime_status=>'online',p_activity_status=>'running',p_agent_status=>'working',p_agent_status_detail=>'running')", [agent])
      await new Promise(resolve => setTimeout(resolve, 20))
      await asOwner(b)
      await b.query('SELECT identity.set_agent_desired_status($1,$2)', [agent, 'offline'])
      await b.query('COMMIT')
      const [fromB] = await pushed()
      expect(fromB!.p.presence).toMatchObject({ desired_status: 'offline', agent_status: null })
      // Between the commits a read is B's commit whole: its value with its number.
      expect(await read()).toEqual(fromB!.p)
      await a.query('COMMIT')
      const fromA = (await pushed()).find(row => row.id !== fromB!.id)!
      // A committed later: a larger number, and its value is built at its commit (its own write and B's).
      expect(fromA.p.presence!.presence_revision).toBeGreaterThan(fromB!.p.presence!.presence_revision as number)
      expect(fromA.p.presence).toMatchObject({ desired_status: 'offline', agent_status: 'working' })
      // updated_at is no order: A's times are from its start, before B's.
      expect(String(fromA.p.presence!.updated_at) <= String(fromB!.p.presence!.updated_at)).toBe(true)
      expect(await read()).toEqual(fromA.p)
    } finally {
      for (const client of [a, b]) await client.query('ROLLBACK').catch(() => undefined)
      await c.query('DELETE FROM realtime.messages WHERE topic=$1', [topic(owner)])
      await c.query('DELETE FROM identity.gugu_device_commands WHERE device_id=$1', [device])
      await c.query('DELETE FROM identity.agent_runtime_states WHERE agent_user_id=$1', [agent])
      await c.query('DELETE FROM identity.agent_presence_revisions WHERE agent_user_id=$1', [agent])
      await c.query('DELETE FROM identity.users WHERE id=$1', [agent])
      await c.query('DELETE FROM identity.gugu_devices WHERE device_id=$1', [device])
      await c.query('DELETE FROM auth.users WHERE id=$1::uuid', [owner])
      await c.query('DELETE FROM chat.account_revision_heads WHERE user_id=$1', [owner])
      for (const client of [a, b, c]) await client.end()
    }
  })
})
