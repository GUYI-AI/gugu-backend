import { randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

/**
 * 回复就是消息(迁移 20261219100000_reply_to_card_is_a_message,取代 20261022151000 的「回复卡片谁也不叫醒」)。
 *
 * 回复一张卡片和回复别的消息一样投递、一样叫醒;作答只在卡片上(经会话 respond),回复从不当答案。拉取
 * (message_agent_wakes)和推送(agent.deliver 设备指令)两头都判:
 *   · 引用 agent 的问题卡回复 ⇒ 叫醒 agent;
 *   · 悄悄话回复 agent 的 App 安装卡 ⇒ 叫醒 agent;
 *   · 引用主人自己的任务卡回复 ⇒ 和群里任何一句话一样,叫醒主动档的 agent;
 *   · 引用 agent 的普通消息回复 ⇒ 叫醒(对照);
 *   · 回滚这次发布以后,回复卡片又谁也不叫醒 —— 证明上面几条是这次迁移带来的。
 * 每条用例 BEGIN…ROLLBACK。
 */
interface DatabaseClient {
  connect(): Promise<void>
  end(): Promise<void>
  query<Row = never>(sql: string, values?: unknown[]): Promise<{ rows: Row[] }>
}
const { Client } = createRequire(import.meta.url)('pg') as {
  Client: new (config: { connectionString: string }) => DatabaseClient
}
let database: DatabaseClient
let owner: string
let agent: string
let group: string

async function inRollback(body: () => Promise<void>): Promise<void> {
  await database.query('BEGIN')
  try {
    await seed()
    await body()
  } finally {
    await database.query('ROLLBACK')
  }
}

async function seed(): Promise<void> {
  owner = randomUUID()
  agent = randomUUID()
  group = randomUUID()
  const device = `dev-${owner}`
  // A device belongs to an account: its key to auth.users is deferred, and a rollback that sets every constraint
  // immediate checks it inside this transaction. The account's trigger already makes its identity row.
  await database.query(`INSERT INTO auth.users (id, email) VALUES ($1::uuid, $1::text || '@reply-card.invalid')`, [owner])
  await database.query(`INSERT INTO identity.users (id, type, display_name) VALUES ($1,'human','owner') ON CONFLICT (id) DO NOTHING`, [owner])
  await database.query(
    `INSERT INTO identity.gugu_devices (device_id, user_id, label, hostname, platform) VALUES ($1,$2,'reply-card','reply-card','darwin')`,
    [device, owner],
  )
  await database.query(
    `INSERT INTO identity.users (id, type, display_name, owner_user_id, device_id) VALUES ($1,'agent','claude',$2,$3)`,
    [agent, owner, device],
  )
  await database.query(`INSERT INTO chat.chats (id, kind, name, creator_user_id) VALUES ($1,'group','project',$2)`, [group, owner])
  // 主动档:没点名的话它也会被叫醒,所以回滚以后的「不叫醒」只能是回复卡片那条规则挡的。
  await database.query(
    `INSERT INTO chat.chat_members (chat_id, user_id, role, listen_mode) VALUES ($1,$2,'owner','active'),($1,$3,'member','active')`,
    [group, owner, agent],
  )
}

const CARDS = {
  question: '{"v":1,"type":"question","text":"用哪个配色?"}',
  'app-install': '{"v":1,"type":"app-install","text":"白板"}',
  task: '{"v":1,"type":"task","text":"整理配色"}',
}

async function post(sender: string, kind: 'text' | keyof typeof CARDS, replyTo: string | null = null, whisperTo: string | null = null): Promise<string> {
  const id = randomUUID()
  await database.query(
    `INSERT INTO chat.messages (id, chat_id, sender_user_id, content, content_type, reply_to_message_id, is_whisper, to_user_ids)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
    // An agent's unaddressed message that is not a reply says '{}' (20261220120000).
    [id, group, sender, kind === 'text' ? '用第二个' : CARDS[kind], kind === 'text' ? 'text' : 'card', replyTo, whisperTo !== null,
      whisperTo ? [whisperTo] : sender === agent && replyTo === null ? [] : null],
  )
  return id
}

async function woken(messageId: string): Promise<{ pulled: string[]; pushed: string[] }> {
  const pulled = (await database.query<{ agent_user_id: string }>(
    'SELECT agent_user_id FROM chat.message_agent_wakes WHERE message_id = $1', [messageId])).rows.map((row) => row.agent_user_id)
  const pushed = (await database.query<{ agent_user_id: string }>(
    `SELECT payload->>'agent_user_id' AS agent_user_id FROM identity.gugu_device_commands
      WHERE type = 'agent.deliver' AND payload->>'message_id' = $1`, [messageId])).rows.map((row) => row.agent_user_id)
  return { pulled, pushed }
}

beforeAll(async () => {
  const url = new URL(process.env.GUGU_INTEGRATION_DATABASE_URL ?? process.env.GUGU_DATABASE_URL ?? '')
  if (!['postgres:', 'postgresql:'].includes(url.protocol) || !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) {
    throw new Error('replyToCardIsAMessage.test requires a loopback PostgreSQL database')
  }
  database = new Client({ connectionString: url.href })
  await database.connect()
})
afterAll(async () => { await database?.end() })

describe('回复就是消息:回复卡片照常叫醒', () => {
  it('主人引用 agent 的问题卡回复 ⇒ 拉取、推送都叫醒 agent', () => inRollback(async () => {
    const card = await post(agent, 'question')
    const reply = await post(owner, 'text', card)
    expect(await woken(reply)).toEqual({ pulled: [agent], pushed: [agent] })
  }))

  it('主人悄悄话回复 agent 的 App 安装卡 ⇒ 叫醒 agent', () => inRollback(async () => {
    const card = await post(agent, 'app-install', null, owner)
    const reply = await post(owner, 'text', card, agent)
    expect(await woken(reply)).toEqual({ pulled: [agent], pushed: [agent] })
  }))

  it('主人引用自己的任务卡回复 ⇒ 和群里任何一句话一样叫醒主动档的 agent', () => inRollback(async () => {
    const card = await post(owner, 'task')
    const reply = await post(owner, 'text', card)
    expect(await woken(reply)).toEqual({ pulled: [agent], pushed: [agent] })
  }))

  it('对照:主人引用 agent 的普通消息回复 ⇒ 叫醒 agent', () => inRollback(async () => {
    const said = await post(agent, 'text')
    const reply = await post(owner, 'text', said)
    expect(await woken(reply)).toEqual({ pulled: [agent], pushed: [agent] })
  }))
})
