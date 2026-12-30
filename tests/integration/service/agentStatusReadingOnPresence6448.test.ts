/** #6448 agent 状态读数上云:presence 行带上宿主写下的读数(基础态 + 附属态)。
 * 判据:① 读数经 set_agent_runtime_state 落两列、进 presence 载荷;② 只改读数的写也发 presence_changed
 * (广播触发器的「没变就不播」比对含这两列);③ 说不出读数的写把两列清空(❌ 留旧话);④ CHECK 拒绝不配对的读数;
 * ⑤ 改签名后只剩一个重载。只连 loopback 库,每个用例用自己的 agent。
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
    throw new Error('agentStatusReadingOnPresence6448 requires disposable loopback PostgreSQL')
  }
  db = new PgClient({ connectionString: url })
  await db.connect()
  await db.query("SET statement_timeout='10s'")
})
afterAll(async () => { await db?.end() })

interface Fixture { owner: string; agent: string; device: string }
async function fixture(body: (f: Fixture) => Promise<void>): Promise<void> {
  const f: Fixture = { owner: randomUUID(), agent: randomUUID(), device: `reading-6448-${randomUUID()}` }
  try {
    await db.query('INSERT INTO auth.users(id,email) VALUES ($1::uuid,$2)', [f.owner, `reading-${f.owner}@example.test`])
    await db.query("INSERT INTO identity.users(id,type,display_name) VALUES ($1,'human','6448 owner') ON CONFLICT (id) DO NOTHING", [f.owner])
    await db.query("INSERT INTO identity.gugu_devices(device_id,user_id,label,hostname,platform,status) VALUES ($1,$2,'6448','isolated','linux','online')", [f.device, f.owner])
    await db.query("INSERT INTO identity.users(id,type,display_name,owner_user_id,device_id,desired_status) VALUES ($1,'agent','6448 agent',$2,$3,'online')", [f.agent, f.owner, f.device])
    await body(f)
  } finally {
    await db.query('ROLLBACK').catch(() => undefined)
    await db.query('DELETE FROM identity.agent_runtime_states WHERE agent_user_id=$1', [f.agent])
    await db.query('DELETE FROM identity.users WHERE id=$1', [f.agent])
    await db.query('DELETE FROM identity.gugu_devices WHERE device_id=$1', [f.device])
    // 删 auth 账号要求那个 human 身份还在(erase_human_account 自己连带清掉 identity 行)。
    await db.query('DELETE FROM auth.users WHERE id=$1::uuid', [f.owner])
    await db.query('DELETE FROM chat.account_revision_heads WHERE user_id=$1', [f.owner])
  }
}

/** 主人以 authenticated 身份调一次 RPC(与客户端同一个角色、同一个 auth.uid())。 */
async function asOwner(owner: string, sql: string, values: unknown[]): Promise<void> {
  await db.query('BEGIN')
  try {
    await db.query("SELECT set_config('request.jwt.claims',$1,true)", [JSON.stringify({ sub: owner, role: 'authenticated' })])
    await db.query('SET LOCAL ROLE authenticated')
    await db.query(sql, values)
    await db.query('COMMIT')
  } catch (error) {
    await db.query('ROLLBACK')
    throw error
  }
}

const WRITE = `SELECT identity.set_agent_runtime_state(
  p_agent_user_id => $1, p_runtime_status => 'online', p_activity_status => $2,
  p_agent_status => $3, p_agent_status_detail => $4)`

async function presence(agent: string): Promise<Record<string, unknown>> {
  const rows = await db.query<{ payload: { presence: Record<string, unknown> } }>(
    'SELECT identity.build_agent_presence_payload($1) AS payload', [agent])
  return rows.rows[0]!.payload.presence
}
/** agent_presence_changed events on the viewer's topic naming the agent: presence's one path to other devices. */
async function presenceEdges(viewer: string, agent: string): Promise<number> {
  const rows = await db.query<{ count: string }>(
    "SELECT count(*) FROM realtime.messages WHERE event='agent_presence_changed' AND topic=$1 AND payload->'agent_user_ids' ? $2",
    [`gugu:user:${viewer}:events`, agent])
  return Number(rows.rows[0]!.count)
}

/** agent_presence_changed per topic; realtime.send adds its own message id, the event names the agents with their values. */
async function presenceEvents(topics: string[]): Promise<Array<{ topic: string; agents: string[] }>> {
  const { rows } = await db.query<{ topic: string; payload: Record<string, unknown> }>(
    "SELECT topic,payload FROM realtime.messages WHERE event='agent_presence_changed' AND topic=ANY($1::text[]) ORDER BY topic, inserted_at", [topics])
  return rows.map(({ topic, payload }) => {
    expect(Object.keys(payload).filter((key) => key !== 'id').sort()).toEqual(['agent_user_ids', 'presences'])
    expect(Object.keys(payload.presences as object).sort()).toEqual([...payload.agent_user_ids as string[]].sort())
    return { topic, agents: payload.agent_user_ids as string[] }
  })
}

describe('#6448 presence 行带上宿主写下的读数', () => {
  it('同群 human 收到 agent_presence_changed，不进账本、不发 wake；agent 只按需读快照', async () => fixture(async (f) => {
    const human = randomUUID()
    const agentViewer = randomUUID()
    const chat = randomUUID()
    const topics = [f.owner, human, agentViewer].map((id) => `gugu:user:${id}:events`)
    const wakeCounts = async (): Promise<Record<string, number>> => {
      const { rows } = await db.query<{ topic: string; count: string }>(
        "SELECT topic, count(*) FROM realtime.messages WHERE event='im_revision_advanced' AND topic=ANY($1::text[]) GROUP BY topic", [topics])
      return Object.fromEntries(rows.map((row) => [row.topic, Number(row.count)]))
    }
    try {
      await db.query('INSERT INTO auth.users(id,email) VALUES ($1::uuid,$2)', [human, `presence-${human}@example.test`])
      await db.query("INSERT INTO identity.users(id,type,display_name) VALUES ($1,'human','presence viewer') ON CONFLICT (id) DO NOTHING", [human])
      await db.query("INSERT INTO identity.users(id,type,display_name,owner_user_id,device_id,desired_status) VALUES ($1,'agent','presence agent viewer',$2,$3,'online')", [agentViewer, f.owner, f.device])
      await db.query("INSERT INTO chat.chats(id,kind,name,creator_user_id) VALUES ($1,'group','presence viewers',$2)", [chat, f.owner])
      await db.query("INSERT INTO chat.chat_members(chat_id,user_id,role) VALUES ($1,$2,'owner'),($1,$3,'member'),($1,$4,'member'),($1,$5,'member')", [chat, f.owner, human, f.agent, agentViewer])
      await db.query('DELETE FROM realtime.messages WHERE topic=ANY($1::text[])', [topics])
      const before = await wakeCounts()
      const { rows: heads } = await db.query<{ user_id: string; revision: string }>(
        'SELECT user_id,revision FROM chat.account_revision_heads WHERE user_id=ANY($1::text[])', [[f.owner, human, agentViewer]])
      const revisionsBefore = Object.fromEntries(heads.map((row) => [row.user_id, row.revision]))

      await asOwner(f.owner, WRITE, [f.agent, 'running', 'needs_user', 'approval'])

      // Presence leaves the account log (S1c): no row, no head advance, no revision wake for any viewer.
      const { rows } = await db.query<{ count: string }>(
        "SELECT count(*) FROM chat.account_revisions WHERE event='presence_changed' AND resource_key->>'agent_user_id'=$1", [f.agent])
      expect(rows[0]!.count).toBe('0')
      const { rows: headsAfter } = await db.query<{ user_id: string; revision: string }>(
        'SELECT user_id,revision FROM chat.account_revision_heads WHERE user_id=ANY($1::text[])', [[f.owner, human, agentViewer]])
      expect(Object.fromEntries(headsAfter.map((row) => [row.user_id, row.revision]))).toEqual(revisionsBefore)
      expect(await wakeCounts()).toEqual(before)
      // Positive control: the realtime event, once per human viewer (owner + shared chat do not double-send), naming the
      // agent and carrying no value; the agent viewer gets none.
      expect(await presenceEvents(topics)).toEqual([f.owner, human].map((id) => `gugu:user:${id}:events`).sort()
        .map((topic) => ({ topic, agents: [f.agent] })))
      expect(await presence(f.agent)).toMatchObject({ activity_status: 'running', agent_status: 'needs_user', agent_status_detail: 'approval' })
      // MCP's remote-status lookup keeps reading the same authoritative snapshot.
      await asOwner(f.owner, 'SELECT identity.get_agent_presence_batch(ARRAY[$1]::text[])', [f.agent])
    } finally {
      await db.query('DELETE FROM chat.chats WHERE id=$1', [chat])
      await db.query('DELETE FROM identity.users WHERE id=$1', [agentViewer])
      await db.query('DELETE FROM auth.users WHERE id=$1::uuid', [human])
      await db.query('DELETE FROM chat.account_revision_heads WHERE user_id=ANY($1::text[])', [[human, agentViewer]])
      await db.query('DELETE FROM realtime.messages WHERE topic=ANY($1::text[])', [topics])
    }
  }))

  it('publishes a start phase independently of the work reading and clears it on the next ordinary write', async () => fixture(async f => {
    const start = `SELECT identity.set_agent_runtime_state(p_agent_user_id => $1, p_activity_status => 'idle',
      p_agent_status => 'idle', p_agent_status_detail => 'plain', p_agent_start_phase => $2)`
    await asOwner(f.owner, WRITE, [f.agent, 'idle', 'idle', 'plain'])
    const before = await presenceEdges(f.owner, f.agent)
    for (const phase of ['starting', 'resuming', 'failed']) {
      await asOwner(f.owner, start, [f.agent, phase])
      const expected = { agent_status: 'idle', agent_status_detail: 'plain', activity_status: 'idle', agent_start_phase: phase }
      expect(await presence(f.agent)).toMatchObject(expected)
      await db.query('BEGIN')
      try {
        await db.query("SELECT set_config('request.jwt.claims',$1,true)", [JSON.stringify({ sub: f.owner, role: 'authenticated' })])
        await db.query('SET LOCAL ROLE authenticated')
        const { rows } = await db.query<{ payload: Record<string, unknown> }>(
          "SELECT identity.get_agent_presence_batch(ARRAY[$1]::text[])->'results'->$1::text->'presence' AS payload", [f.agent])
        expect(rows[0]!.payload).toMatchObject(expected)
      } finally { await db.query('ROLLBACK') }
    }
    await expect(asOwner(f.owner, start, [f.agent, 'other'])).rejects.toMatchObject({ code: '23514' })
    await asOwner(f.owner, WRITE, [f.agent, 'idle', 'idle', 'plain'])
    expect(await presence(f.agent)).toMatchObject({ agent_start_phase: null, agent_status_detail: 'plain' })
    expect(await presenceEdges(f.owner, f.agent)).toBe(before + 4)
  }))

  it('最后一次交互落一列、进单个与批量 presence;不带它的写保留原值;只它变了也发 presence_changed', async () => fixture(async (f) => {
    const write = `SELECT identity.set_agent_runtime_state(p_agent_user_id => $1, p_activity_status => $2,
      p_agent_status => $3, p_agent_status_detail => $4, p_last_interacted_at => $5::timestamptz)`
    await asOwner(f.owner, write, [f.agent, 'running', 'working', 'running', '2026-11-21T10:00:00Z'])
    const at = async () => Date.parse(String((await presence(f.agent)).last_interacted_at))
    expect(await at()).toBe(Date.parse('2026-11-21T10:00:00Z'))
    await asOwner(f.owner, WRITE, [f.agent, 'idle', 'idle', 'plain'])
    expect(await at(), 'a write that does not carry it keeps it').toBe(Date.parse('2026-11-21T10:00:00Z'))
    const before = await presenceEdges(f.owner, f.agent)
    await asOwner(f.owner, write, [f.agent, 'idle', 'idle', 'plain', '2026-11-21T10:05:00Z'])
    expect(await presenceEdges(f.owner, f.agent), 'only the interaction moved: still published').toBe(before + 1)
    await db.query('BEGIN')
    try {
      await db.query("SELECT set_config('request.jwt.claims',$1,true)", [JSON.stringify({ sub: f.owner, role: 'authenticated' })])
      await db.query('SET LOCAL ROLE authenticated')
      const { rows } = await db.query<{ batch: { results: Record<string, { presence: Record<string, unknown> }> } }>(
        'SELECT identity.get_agent_presence_batch(ARRAY[$1]::text[]) AS batch', [f.agent])
      expect(Date.parse(String(rows[0]!.batch.results[f.agent]!.presence.last_interacted_at))).toBe(Date.parse('2026-11-21T10:05:00Z'))
    } finally { await db.query('ROLLBACK') }
  }))

  it('读数落两列、进 presence 载荷;running/idle 投影照旧', async () => fixture(async (f) => {
    await asOwner(f.owner, WRITE, [f.agent, 'running', 'needs_user', 'approval'])
    expect(await presence(f.agent)).toMatchObject({
      activity_status: 'running',
      agent_status: 'needs_user',
      agent_status_detail: 'approval',
    })
  }))

  it('只改读数的写(投影不变)也发 presence_changed —— 别的设备才看得到从「在跑」变成「等你」', async () => fixture(async (f) => {
    await asOwner(f.owner, WRITE, [f.agent, 'running', 'working', 'running'])
    const before = await presenceEdges(f.owner, f.agent)
    await asOwner(f.owner, WRITE, [f.agent, 'running', 'needs_user', 'question'])
    expect(await presenceEdges(f.owner, f.agent)).toBeGreaterThan(before)
    // 阴控:同一句话再写一遍(只动 last_seen_at)不播。
    const settled = await presenceEdges(f.owner, f.agent)
    await asOwner(f.owner, WRITE, [f.agent, 'running', 'needs_user', 'question'])
    expect(await presenceEdges(f.owner, f.agent)).toBe(settled)
  }))

  it('一个事务里改了几个 agent,每个查看者只收一条 agent_presence_changed,列出这几个 agent', async () => fixture(async (f) => {
    const second = randomUUID()
    const topic = `gugu:user:${f.owner}:events`
    try {
      await db.query("INSERT INTO identity.users(id,type,display_name,owner_user_id,device_id,desired_status) VALUES ($1,'agent','6448 second',$2,$3,'online')", [second, f.owner, f.device])
      await db.query('DELETE FROM realtime.messages WHERE topic=$1', [topic])
      await db.query('BEGIN')
      try {
        await db.query("SELECT set_config('request.jwt.claims',$1,true)", [JSON.stringify({ sub: f.owner, role: 'authenticated' })])
        await db.query('SET LOCAL ROLE authenticated')
        for (const agent of [f.agent, second, f.agent]) {
          await db.query(WRITE, [agent, 'running', 'working', agent === second ? 'parked' : 'running'])
          await db.query(WRITE, [agent, 'running', 'needs_user', 'question'])
        }
        await db.query('COMMIT')
      } catch (error) { await db.query('ROLLBACK'); throw error }
      expect(await presenceEvents([topic])).toEqual([{ topic, agents: [f.agent, second] }])
    } finally {
      await db.query('DELETE FROM identity.agent_runtime_states WHERE agent_user_id=$1', [second])
      await db.query('DELETE FROM identity.users WHERE id=$1', [second])
      await db.query('DELETE FROM realtime.messages WHERE topic=$1', [topic])
    }
  }))

  it('说不出读数的写把两列清空,❌ 留着上一句', async () => fixture(async (f) => {
    await asOwner(f.owner, WRITE, [f.agent, 'running', 'working', 'parked'])
    await asOwner(f.owner, "SELECT identity.set_agent_runtime_state(p_agent_user_id => $1, p_runtime_status => 'offline', p_activity_status => 'idle')", [f.agent])
    expect(await presence(f.agent)).toMatchObject({ activity_status: 'idle', agent_status: null, agent_status_detail: null })
  }))

  it('CHECK 只放行配对的读数:附属态必须属于它的基础态,出错没有附属态', async () => fixture(async (f) => {
    for (const [status, detail] of [['idle', 'approval'], ['error', 'done'], ['working', null], [null, 'running'], ['online', null]] as const) {
      if (status === 'working') {
        // working 不带附属态是合法的(某家量不到附属态):阳控。
        await asOwner(f.owner, WRITE, [f.agent, 'running', status, detail])
        continue
      }
      await expect(asOwner(f.owner, WRITE, [f.agent, 'idle', status, detail]), `${status}/${detail}`)
        .rejects.toMatchObject({ code: '23514' })
    }
  }))

  it('只有一个 set_agent_runtime_state:两参的老调用照样解析(不产生重载歧义)', async () => fixture(async (f) => {
    await asOwner(f.owner, WRITE, [f.agent, 'running', 'working', 'running'])
    await asOwner(f.owner, 'SELECT identity.set_agent_runtime_state($1,$2)', [f.agent, 'offline'])
    const overloads = await db.query<{ count: string }>(
      "SELECT count(*) FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='identity' AND p.proname='set_agent_runtime_state'")
    expect(Number(overloads.rows[0]!.count)).toBe(1)
    expect(await presence(f.agent)).toMatchObject({ agent_status: null, agent_status_detail: null })
  }))
})
