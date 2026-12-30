// The agent pair wake limit is withdrawn by 20261128145000_revert_agent_pair_wake_limit:
// chat.record_message_agent_wakes() keeps the pre-#1615 routing and chat.agent_exchange_partner is gone.
//
// Judged on the real database: the wake record (chat.message_agent_wakes, the only thing the inbox pull reads). Each
// message's created_at is written explicitly, so cadence is data in the row and no assertion depends on the wall clock.
//
// Run: `GUGU_INTEGRATION_DATABASE_URL=postgresql://postgres:postgres@127.0.0.1:54322/postgres \
//        pnpm exec vitest run agentWakeNoPairLimit`
import { createRequire } from 'node:module'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

interface QueryResult<Row> { rows: Row[] }
interface DatabaseClient {
  connect(): Promise<void>
  end(): Promise<void>
  query<Row = never>(sql: string, values?: unknown[]): Promise<QueryResult<Row>>
}

const { Client } = createRequire(import.meta.url)('pg') as {
  Client: new (config: { connectionString: string }) => DatabaseClient
}
const DATABASE_URL = (
  process.env.GUGU_INTEGRATION_DATABASE_URL ?? process.env.GUGU_DATABASE_URL ?? ''
).trim()
// Pre-#1615 trigger, plus call recording (20261201142000), the marker argument
// passed to the failure wake guard (20261202232000) and the one "wakes no one" question (chat_private.message_never_wakes,
// 20261220120000). No pair-budget path is added; the bot-to-bot exclusion of 20261218130000_group_bots is gone again
// (20261220190000_bots_as_agents). Seat selection precedes the wake check (20261226187500) and now selects
// by recipient, including the implicit private peer and retained reply targets (20261226188100).
const NO_PAIR_LIMIT_WITH_FAILURE_GUARD_MD5 = '1e1f1cab46a96db3e4352d2743f3dc22'

let database: DatabaseClient

function requireLoopbackDatabase(): void {
  let parsed: URL
  try {
    parsed = new URL(DATABASE_URL)
  } catch {
    throw new Error('GUGU_INTEGRATION_DATABASE_URL is required')
  }
  if (!['postgres:', 'postgresql:'].includes(parsed.protocol)) {
    throw new Error(`agentWakeNoPairLimit.test requires PostgreSQL, got ${parsed.protocol}`)
  }
  if (!['127.0.0.1', 'localhost', '::1'].includes(parsed.hostname)) {
    throw new Error(`agentWakeNoPairLimit.test requires loopback PostgreSQL, got ${parsed.hostname}`)
  }
}

function uid(tag: string, n: number): string {
  return `${tag.padEnd(8, '0').slice(0, 8)}-1615-4000-8000-${String(n).padStart(12, '0')}`
}

beforeAll(async () => {
  requireLoopbackDatabase()
  database = new Client({ connectionString: DATABASE_URL })
  await database.connect()
})
afterAll(async () => { await database?.end() })

async function inRollback(body: () => Promise<void>): Promise<void> {
  await database.query('BEGIN')
  try {
    await body()
  } finally {
    await database.query('ROLLBACK')
  }
}

interface Room { owner: string; a: string; b: string; group: string }

/** A group made two hours ago: its owner and two passive agents on the owner's device. */
async function seedRoom(tag: string): Promise<Room> {
  const room: Room = { owner: uid(tag, 1), a: uid(tag, 4), b: uid(tag, 5), group: uid(tag, 11) }
  const device = `dev-1615-${tag}`
  await database.query(`INSERT INTO identity.users (id, type, display_name) VALUES ($1,'human','Owner')`, [room.owner])
  await database.query(
    `INSERT INTO identity.gugu_devices (device_id, user_id, label, hostname, platform) VALUES ($1, $2, 'it-1615', 'it-1615', 'darwin')`,
    [device, room.owner],
  )
  for (const [index, agent] of [room.a, room.b].entries()) {
    await database.query(
      `INSERT INTO identity.users (id, type, display_name, owner_user_id, device_id) VALUES ($1,'agent',$2,$3,$4)`,
      [agent, ['Analyst', 'Writer'][index], room.owner, device],
    )
  }
  await database.query(`INSERT INTO chat.chats (id, kind, name, creator_user_id) VALUES ($1,'group','Weekly report',$2)`, [room.group, room.owner])
  await database.query(
    `INSERT INTO chat.chat_members (chat_id, user_id, role, listen_mode)
     SELECT $1, u, CASE WHEN u = $2 THEN 'owner' ELSE 'member' END, 'passive' FROM unnest($3::text[]) AS u`,
    [room.group, room.owner, [room.owner, room.a, room.b]],
  )
  await database.query(`UPDATE chat.chats SET created_at = now() - interval '2 hours' WHERE id = $1`, [room.group])
  await database.query(`UPDATE chat.chat_members SET joined_at = now() - interval '2 hours' WHERE chat_id = $1`, [room.group])
  return room
}

let sent = 0
/** Writes one text message `at` seconds after an hour ago and returns the agents it woke. */
async function send(room: Room, message: { from: string; to?: string[] | null; replyTo?: string | null; at: number }) {
  sent += 1
  const id = uid('aa', 100000 + sent)
  await database.query(
    `INSERT INTO chat.messages (id, chat_id, sender_user_id, content, content_type, to_user_ids, reply_to_message_id, created_at)
     VALUES ($1, $2, $3, $4, 'text', $5, $6, now() - interval '1 hour' + make_interval(secs => $7))`,
    [id, room.group, message.from, `message ${sent}`, message.to ?? null, message.replyTo ?? null, message.at],
  )
  const { rows } = await database.query<{ agent_user_id: string }>(
    `SELECT agent_user_id FROM chat.message_agent_wakes WHERE message_id = $1 ORDER BY agent_user_id`, [id],
  )
  return { id, woke: rows.map((row) => row.agent_user_id) }
}

describe('agent wakes without a pair limit (#1615 withdrawn)', () => {
  it('the wake trigger preserves unlimited routing with the failure guard and no pair helper', async () => {
    const { rows: [row] } = await database.query<{ md5: string; helper: boolean }>(
      `SELECT md5(pg_get_functiondef('chat.record_message_agent_wakes()'::regprocedure)) AS md5,
              to_regprocedure('chat.agent_exchange_partner(text,bigint,timestamptz,text)') IS NOT NULL AS helper`,
    )
    expect(row).toEqual({ md5: NO_PAIR_LIMIT_WITH_FAILURE_GUARD_MD5, helper: false })
  })

  it('two agents naming each other 10 s apart wake each other every time', async () => {
    await inRollback(async () => {
      const room = await seedRoom('ab01')
      for (let i = 0; i < 20; i += 1) {
        const [from, to] = i % 2 === 0 ? [room.a, room.b] : [room.b, room.a]
        expect((await send(room, { from, to: [to], at: i * 10 })).woke).toEqual([to])
      }
    })
  })

  it('an agent\'s group reply without a list wakes the author again', async () => {
    await inRollback(async () => {
      const room = await seedRoom('ab02')
      const handoff = await send(room, { from: room.a, to: [room.b], at: 0 })
      expect((await send(room, { from: room.b, replyTo: handoff.id, at: 10 })).woke).toEqual([room.a])
    })
  })
})
