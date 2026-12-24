/** The model an agent runs on, on presence (20261126213000_presence_model_name.sql).
 * Checks: (1) p_model_name lands in one column and in the single and batch presence payloads; (2) a write that does
 * not carry it keeps the stored value; (3) '' clears it; (4) a write that only changes it still publishes
 * agent_presence_changed (the broadcast trigger's "unchanged ⇒ no broadcast" comparison includes it); (5) a member of a
 * shared chat, not only the owner, reads it; (6) set_agent_runtime_state still has one overload.
 * Loopback database only; each case uses its own agent.
 */
import { randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

interface Client {
  connect(): Promise<void>
  end(): Promise<void>
  query<T = Record<string, unknown>>(sql: string, values?: unknown[]): Promise<{ rows: T[] }>
}
const { Client: PgClient } = createRequire(import.meta.url)('pg') as {
  Client: new (config: { connectionString: string }) => Client
}
const url = process.env.GUGU_INTEGRATION_DATABASE_URL ?? process.env.GUGU_DATABASE_URL ?? ''
let db: Client

beforeAll(async () => {
  const parsed = new URL(url)
  if (!['postgres:', 'postgresql:'].includes(parsed.protocol)
    || !['localhost', '127.0.0.1', '[::1]'].includes(parsed.hostname)) {
    throw new Error('agentModelNameOnPresence requires disposable loopback PostgreSQL')
  }
  db = new PgClient({ connectionString: url })
  await db.connect()
  await db.query("SET statement_timeout='10s'")
})
afterAll(async () => { await db?.end() })

interface Fixture { owner: string; member: string; agent: string; device: string; chat: string }
async function fixture(body: (f: Fixture) => Promise<void>): Promise<void> {
  const f: Fixture = { owner: randomUUID(), member: randomUUID(), agent: randomUUID(), device: `model-name-${randomUUID()}`, chat: randomUUID() }
  try {
    for (const human of [f.owner, f.member]) {
      await db.query('INSERT INTO auth.users(id,email) VALUES ($1::uuid,$2)', [human, `model-name-${human}@example.test`])
      await db.query("INSERT INTO identity.users(id,type,display_name) VALUES ($1,'human','model name human') ON CONFLICT (id) DO NOTHING", [human])
    }
    await db.query("INSERT INTO identity.gugu_devices(device_id,user_id,label,hostname,platform,status) VALUES ($1,$2,'model','isolated','linux','online')", [f.device, f.owner])
    await db.query("INSERT INTO identity.users(id,type,display_name,owner_user_id,device_id,desired_status) VALUES ($1,'agent','model name agent',$2,$3,'online')", [f.agent, f.owner, f.device])
    await body(f)
  } finally {
    await db.query('ROLLBACK').catch(() => undefined)
    await db.query('DELETE FROM chat.chats WHERE id=$1', [f.chat])
    await db.query('DELETE FROM identity.agent_runtime_states WHERE agent_user_id=$1', [f.agent])
    await db.query('DELETE FROM identity.users WHERE id=$1', [f.agent])
    await db.query('DELETE FROM identity.gugu_devices WHERE device_id=$1', [f.device])
    // Deleting the auth account needs the human identity in place (erase_human_account removes it).
    for (const human of [f.owner, f.member]) {
      await db.query('DELETE FROM auth.users WHERE id=$1::uuid', [human])
      await db.query('DELETE FROM chat.account_revision_heads WHERE user_id=$1', [human])
    }
  }
}

/** One RPC as an authenticated user (the client's role and auth.uid()). */
async function as<T = Record<string, unknown>>(user: string, sql: string, values: unknown[]): Promise<T[]> {
  await db.query('BEGIN')
  try {
    await db.query("SELECT set_config('request.jwt.claims',$1,true)", [JSON.stringify({ sub: user, role: 'authenticated' })])
    await db.query('SET LOCAL ROLE authenticated')
    const { rows } = await db.query<T>(sql, values)
    await db.query('COMMIT')
    return rows
  } catch (error) {
    await db.query('ROLLBACK')
    throw error
  }
}

const WRITE_MODEL = `SELECT identity.set_agent_runtime_state(p_agent_user_id => $1, p_activity_status => 'idle',
  p_agent_status => 'idle', p_agent_status_detail => 'plain', p_model_name => $2)`
const WRITE_PLAIN = `SELECT identity.set_agent_runtime_state(p_agent_user_id => $1, p_runtime_status => 'online',
  p_activity_status => 'idle', p_agent_status => 'idle', p_agent_status_detail => 'plain')`

async function modelName(agent: string): Promise<unknown> {
  const { rows } = await db.query<{ payload: { presence: Record<string, unknown> } }>(
    'SELECT identity.build_agent_presence_payload($1) AS payload', [agent])
  return rows[0]!.payload.presence.model_name
}
/** agent_presence_changed events on the viewer's topic naming the agent. */
async function presenceEdges(viewer: string, agent: string): Promise<number> {
  const { rows } = await db.query<{ count: string }>(
    "SELECT count(*) FROM realtime.messages WHERE event='agent_presence_changed' AND topic=$1 AND payload->'agent_user_ids' ? $2",
    [`gugu:user:${viewer}:events`, agent])
  return Number(rows[0]!.count)
}

describe('agent model name on presence', () => {
  it('lands in one column and in the single presence payload; a write without it keeps it; blank clears it', async () => fixture(async (f) => {
    await as(f.owner, WRITE_MODEL, [f.agent, 'Opus 5.5'])
    expect(await modelName(f.agent)).toBe('Opus 5.5')
    await as(f.owner, WRITE_PLAIN, [f.agent])
    expect(await modelName(f.agent), 'a write that does not carry it keeps it').toBe('Opus 5.5')
    await as(f.owner, WRITE_MODEL, [f.agent, '  '])
    expect(await modelName(f.agent), 'blank = the host says there is no nameable model').toBeNull()
  }))

  it('a write that only changes the model still publishes agent_presence_changed', async () => fixture(async (f) => {
    await as(f.owner, WRITE_MODEL, [f.agent, 'Opus 5.5'])
    const before = await presenceEdges(f.owner, f.agent)
    await as(f.owner, WRITE_MODEL, [f.agent, 'Opus 5.5'])
    expect(await presenceEdges(f.owner, f.agent), 'nothing changed: not published').toBe(before)
    await as(f.owner, WRITE_MODEL, [f.agent, 'Sonnet 5.5'])
    expect(await presenceEdges(f.owner, f.agent), 'only the model moved: still published').toBe(before + 1)
  }))

  it('a member of a shared chat reads it through the batch presence', async () => fixture(async (f) => {
    await db.query("INSERT INTO chat.chats(id,kind,name,creator_user_id) VALUES ($1,'group','model name',$2)", [f.chat, f.owner])
    await db.query("INSERT INTO chat.chat_members(chat_id,user_id,role) VALUES ($1,$2,'owner'),($1,$3,'member'),($1,$4,'member')", [f.chat, f.owner, f.member, f.agent])
    await as(f.owner, WRITE_MODEL, [f.agent, 'Gemini 3.5 Flash'])
    const rows = await as<{ batch: { results: Record<string, { presence: Record<string, unknown> }> } }>(
      f.member, 'SELECT identity.get_agent_presence_batch(ARRAY[$1]::text[]) AS batch', [f.agent])
    expect(rows[0]!.batch.results[f.agent]!.presence.model_name).toBe('Gemini 3.5 Flash')
  }))

  it('set_agent_runtime_state keeps a single overload; the two-argument call still resolves', async () => fixture(async (f) => {
    await as(f.owner, 'SELECT identity.set_agent_runtime_state($1,$2)', [f.agent, 'offline'])
    const overloads = await db.query<{ count: string }>(
      "SELECT count(*) FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='identity' AND p.proname='set_agent_runtime_state'")
    expect(Number(overloads.rows[0]!.count)).toBe(1)
  }))
})
