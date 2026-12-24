// A page an agent works sends in that agent's name: the App's send calls send_message_idempotent with
// the person's token and p_sender_user_id = the person's agent, a whisper. The person does not see that whisper, and the
// writer uses the sender's receipt for both a new send and a replay. Against a real database:
//   · the person's own send is as before, and the App count answers nothing for it;
//   · as their own agent: sent, a replay converges, a changed replay is a conflict, and its whispers are counted;
//   · a sender that is not their own agent is refused, as before;
//   · called directly, the App count says nothing of another person's agent, and a whisper sent TO their agent stays
//     unreadable; anon cannot call it.
//
// Same shape as messageViaAppF16: loopback PostgreSQL, `GUGU_INTEGRATION_DATABASE_URL`, each case BEGIN…ROLLBACK.
// Run: `GUGU_INTEGRATION_DATABASE_URL=postgresql://postgres:postgres@127.0.0.1:34890/postgres \
//       pnpm exec vitest run sendAsOwnAgentWhisper`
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
const DATABASE_URL = (process.env.GUGU_INTEGRATION_DATABASE_URL ?? process.env.GUGU_DATABASE_URL ?? '').trim()
let database: DatabaseClient

beforeAll(async () => {
  const parsed = new URL(DATABASE_URL)
  if (!['127.0.0.1', 'localhost', '::1'].includes(parsed.hostname)) {
    throw new Error(`sendAsOwnAgentWhisper.test requires loopback PostgreSQL, got ${parsed.hostname}`)
  }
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

function uid(tag: string, n: number): string {
  const head = tag.padEnd(8, '0').slice(0, 8).replace(/[^0-9a-f]/g, '0')
  return `${head}-a9e0-4000-8000-${String(n).padStart(12, '0')}`
}
let counter = 0
function messageId(): string {
  counter += 1
  return `7e5c0000-a9e0-4000-8000-${String(counter).padStart(12, '0')}`
}

interface Room { owner: string; alice: string; agent: string; other: string; otherAgent: string; group: string; second: string }

/** A group G: the owner, Alice, the owner's agent, another person and their agent. A second chat G2: the owner and their agent. */
async function seedRoom(tag: string): Promise<Room> {
  const room: Room = { owner: uid(tag, 1), alice: uid(tag, 2), agent: uid(tag, 3), other: uid(tag, 4), otherAgent: uid(tag, 5), group: uid(tag, 11), second: uid(tag, 12) }
  for (const [id, name] of [[room.owner, '主人'], [room.alice, 'Alice'], [room.other, '另一个人']] as const) {
    await database.query(`INSERT INTO identity.users (id, type, display_name) VALUES ($1,'human',$2)`, [id, name])
  }
  for (const [agent, person, device] of [[room.agent, room.owner, `dev-asagent-${tag}-1`], [room.otherAgent, room.other, `dev-asagent-${tag}-2`]] as const) {
    await database.query(`INSERT INTO identity.gugu_devices (device_id, user_id, label, hostname, platform) VALUES ($1,$2,'asagent','asagent','darwin')`, [device, person])
    await database.query(`INSERT INTO identity.users (id, type, display_name, owner_user_id, device_id) VALUES ($1,'agent','Agent',$2,$3)`, [agent, person, device])
  }
  await database.query(`INSERT INTO chat.chats (id, kind, name, creator_user_id) VALUES ($1,'group','G',$3),($2,'group','G2',$3)`, [room.group, room.second, room.owner])
  await database.query(`UPDATE chat.chats SET created_at = now() - interval '1 hour' WHERE id IN ($1,$2)`, [room.group, room.second])
  for (const user of [room.owner, room.alice, room.agent, room.other, room.otherAgent]) {
    await database.query(`INSERT INTO chat.chat_members (chat_id, user_id, role) VALUES ($1,$2,$3)`, [room.group, user, user === room.owner ? 'owner' : 'member'])
  }
  for (const user of [room.owner, room.agent]) {
    await database.query(`INSERT INTO chat.chat_members (chat_id, user_id, role) VALUES ($1,$2,$3)`, [room.second, user, user === room.owner ? 'owner' : 'member'])
  }
  return room
}

/** As `userId` (authenticated, their claims), inside the running transaction; a failure is returned, not thrown. */
async function as<Row>(userId: string, sql: string, values: unknown[], role = 'authenticated'): Promise<{ rows?: Row[]; error?: { code: string; message: string } }> {
  await database.query('SAVEPOINT as_user')
  try {
    await database.query(`SELECT set_config('request.jwt.claims', $1, true), set_config('role', $2, true)`, [JSON.stringify({ sub: userId, role }), role])
    const { rows } = await database.query<Row>(sql, values)
    await database.query('RELEASE SAVEPOINT as_user')
    await database.query(`SELECT set_config('role', 'postgres', true)`)
    return { rows }
  } catch (error) {
    await database.query('ROLLBACK TO SAVEPOINT as_user')
    await database.query(`SELECT set_config('role', 'postgres', true)`)
    const failure = error as { code?: string; message?: string }
    return { error: { code: String(failure.code), message: String(failure.message) } }
  }
}

/** The App's send, as gugu calls it: `caller`'s token, `sender` in the row, a whisper to `to`, through App `app`. */
function send(room: Room, caller: string, sender: string, to: string, id: string, app = 'calendar', content = 'a to-do for Friday') {
  return as<{ id: string; sender_user_id: string; is_whisper: boolean; via_app: string | null }>(
    caller,
    'SELECT id, sender_user_id, is_whisper, via_app FROM chat.send_message_idempotent($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)',
    [id, room.group, sender, [to], content, 'text', null, null, false, true, app],
  )
}

/** What the App count answers to `caller`, called directly (not through the send), for App `app`. */
async function appCount(caller: string, chat: string, sender: string, app = 'calendar') {
  const count = await as<{ n: number | null }>(caller, 'SELECT chat.own_agent_app_sends($1,$2,$3) AS n', [chat, sender, app])
  // The error first: a NULL count is an answer, and `??` would read past it.
  return count.error ?? count.rows?.[0]?.n
}

describe('an App\'s send in the person\'s own agent\'s name', () => {
  it('the person\'s own send is as before; the App count answers nothing for it (NULL, not 0)', async () => {
    await inRollback(async () => {
      const room = await seedRoom('as1')
      const id = messageId()
      const sent = await send(room, room.owner, room.owner, room.alice, id)
      expect(sent.error).toBeUndefined()
      expect(sent.rows?.[0]).toEqual({ id, sender_user_id: room.owner, is_whisper: true, via_app: 'calendar' })
      expect(await appCount(room.owner, room.group, room.owner)).toBeNull()
    })
  })

  it('as their own agent: sent and read back, a replay converges, a changed replay is a conflict', async () => {
    await inRollback(async () => {
      const room = await seedRoom('as2')
      const id = messageId()
      const sent = await send(room, room.owner, room.agent, room.alice, id)
      expect(sent.error).toBeUndefined()
      expect(sent.rows?.[0]).toEqual({ id, sender_user_id: room.agent, is_whisper: true, via_app: 'calendar' })
      expect((await send(room, room.owner, room.agent, room.alice, id)).rows?.[0]?.id).toBe(id)
      const { rows } = await database.query<{ n: string }>('SELECT count(*) AS n FROM chat.messages WHERE id = $1', [id])
      expect(Number(rows[0]!.n)).toBe(1)
      const changed = await send(room, room.owner, room.agent, room.alice, id, 'calendar', 'something else')
      expect(changed.error?.code).toBe('23505')
      expect(changed.error?.message).toMatch(/^idempotency conflict for message/)
    })
  })

  it('their agent\'s whispers are counted: the 30th goes in, the 31st is PT429; the person\'s own count is apart', async () => {
    await inRollback(async () => {
      const room = await seedRoom('as3')
      for (let n = 1; n <= 30; n += 1) {
        expect((await send(room, room.owner, room.agent, room.alice, messageId(), 'calendar', `n${n}`)).error, `message ${n}`).toBeUndefined()
      }
      expect(await appCount(room.owner, room.group, room.agent)).toBe(30)
      const refused = await send(room, room.owner, room.agent, room.alice, messageId(), 'calendar', 'n31')
      expect(refused.error?.code).toBe('PT429')
      expect((await send(room, room.owner, room.owner, room.alice, messageId())).error).toBeUndefined()
    })
  })

  it('a sender that is not their own agent is refused, as before', async () => {
    await inRollback(async () => {
      const room = await seedRoom('as4')
      expect((await send(room, room.owner, room.otherAgent, room.alice, messageId())).error?.code).toBe('42501')
    })
  })

  it('called directly: the App count says nothing of another person\'s agent', async () => {
    await inRollback(async () => {
      const room = await seedRoom('as5')
      const others = messageId()
      expect((await send(room, room.other, room.otherAgent, room.alice, others)).error).toBeUndefined()
      expect(await appCount(room.owner, room.group, room.otherAgent)).toBeNull()
    })
  })

  it('confirms a native text reply without exposing a parent whisper to the login', async () => {
    await inRollback(async () => {
      const room = await seedRoom('ac9')
      const parent = messageId()
      const child = messageId()
      const sql = `SELECT id, reply_to_message_id, reply_to_content FROM chat.send_message_idempotent(
        $1,$2,$3,$4,$5,'text',$6,NULL,false,true)`
      const sendText = (id: string, content: string, reply: string | null) =>
        as(room.owner, sql, [id, room.group, room.agent, [room.alice], content, reply])
      expect((await sendText(parent, 'private parent', null)).rows).toHaveLength(1)
      const sent = await sendText(child, 'private reply', parent)
      expect(sent.rows).toEqual([{ id: child, reply_to_message_id: parent, reply_to_content: null }])
      expect(await sendText(child, 'private reply', parent)).toEqual(sent)
      expect((await as(room.alice, 'SELECT content FROM chat.messages_view WHERE id=$1', [parent])).rows)
        .toEqual([{ content: 'private parent' }])
    })
  })

  it('a whisper sent TO their agent is readable to them (20261222170000_whisper_owner_party)', async () => {
    await inRollback(async () => {
      const room = await seedRoom('as6')
      const toAgent = messageId()
      expect((await send(room, room.alice, room.alice, room.agent, toAgent)).error).toBeUndefined()
      expect(await appCount(room.owner, room.group, room.alice)).toBeNull()
      const seen = await as<{ n: string }>(room.owner, 'SELECT count(*) AS n FROM chat.messages WHERE id = $1', [toAgent])
      expect(Number(seen.rows?.[0]?.n)).toBe(1)
    })
  })

  it('anon cannot call the App count', async () => {
    await inRollback(async () => {
      const room = await seedRoom('as7')
      expect((await as(room.owner, 'SELECT chat.own_agent_app_sends($1,$2,$3)', [room.group, room.agent, 'calendar'], 'anon')).error?.code).toBe('42501')
    })
  })
})
