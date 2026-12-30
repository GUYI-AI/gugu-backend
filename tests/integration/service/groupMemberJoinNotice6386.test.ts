// @@@6386 「X 加入了群聊」这行灰字 —— 对着**真库**跑的判官。
//
// 规则活在入群的唯一入口 chat.insert_group_member 里(20261022105000 起;以前是 chat_members 的语句级触发器),
// 界面只是把它画出来,所以只有真库判得了:
//   · 群里有人进来 → 一行系统消息,入群者 id 编在 client_message_id(客户端据此画可点的 @);每次入群一行;
//   · 建群时直接写进去的群主与初始成员、私聊、话题、本来就在群里的 → 都不发;
//   · 调用方说不提示(p_announce = false,任务 agent)→ 不发;
//   · 这行灰字不唤醒 agent:没有发信人、也没点名(#6860 的唤醒谓词);点名 agent 的系统消息是正对照。
//
// 与 agentFloodThreshold5856 同形:loopback PostgreSQL、`GUGU_INTEGRATION_DATABASE_URL`。
// 跑法:`GUGU_INTEGRATION_DATABASE_URL=postgresql://postgres:postgres@127.0.0.1:34890/postgres \
//        pnpm exec vitest run groupMemberJoinNotice6386`
//
// 每条用例 BEGIN…ROLLBACK。夹具按产品的样子建群带群主(直接写入,不走入口,不发)。
// 每条否定断言都配正对照。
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

let database: DatabaseClient

function requireLoopbackDatabase(): void {
  let parsed: URL
  try {
    parsed = new URL(DATABASE_URL)
  } catch {
    throw new Error('GUGU_INTEGRATION_DATABASE_URL is required')
  }
  if (!['postgres:', 'postgresql:'].includes(parsed.protocol)) {
    throw new Error(`groupMemberJoinNotice6386.test requires PostgreSQL, got ${parsed.protocol}`)
  }
  if (!['127.0.0.1', 'localhost', '::1'].includes(parsed.hostname)) {
    throw new Error(`groupMemberJoinNotice6386.test requires loopback PostgreSQL, got ${parsed.hostname}`)
  }
}

function uid(tag: string, n: number): string {
  const head = tag.padEnd(8, '0').slice(0, 8).replace(/[^0-9a-f]/g, '0')
  return `${head}-cccc-4000-8000-${String(n).padStart(12, '0')}`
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

interface Room { owner: string; group: string; alice: string; bob: string; agent: string }

async function user(id: string, type: 'human' | 'agent', name: string, device: string | null = null): Promise<void> {
  await database.query(
    `INSERT INTO identity.users (id, type, display_name, device_id) VALUES ($1,$2,$3,$4)`,
    [id, type, name, device],
  )
}

/** 一个一小时前建好的群,群主在里面;Alice、Bob、一个 agent 待命,还没入群。 */
async function seedRoom(tag: string): Promise<Room> {
  const room: Room = {
    owner: uid(tag, 1), alice: uid(tag, 2), bob: uid(tag, 3), agent: uid(tag, 4), group: uid(tag, 11),
  }
  // agent 像宿主跑的 agent 一样挂在一台设备上,设备归群主。
  const device = `dev-join-${tag}`
  await database.query(
    `INSERT INTO identity.gugu_devices (device_id, user_id, label, hostname, platform)
     VALUES ($1, $2, 'join', 'join', 'darwin')`,
    [device, room.owner],
  )
  await user(room.owner, 'human', '群主')
  await user(room.alice, 'human', 'Alice')
  await user(room.bob, 'human', 'Bob')
  await user(room.agent, 'agent', 'Claude 5', device)
  // 与产品里建群同形:群主作为初始成员直接写进去,不走入群入口,不发。
  await database.query(
    `INSERT INTO chat.chats (id, kind, name, creator_user_id) VALUES ($1,'group','群',$2)`,
    [room.group, room.owner],
  )
  await database.query(
    `INSERT INTO chat.chat_members (chat_id, user_id, role) VALUES ($1,$2,'owner')`,
    [room.group, room.owner],
  )
  return room
}

interface Notice { id: string; content: string; client_message_id: string; sender_user_id: string | null }

async function joinNotices(chatId: string): Promise<Notice[]> {
  const { rows } = await database.query<Notice>(
    `SELECT id, content, client_message_id, sender_user_id FROM chat.messages
     WHERE chat_id = $1 AND content_type = 'system' AND client_message_id LIKE 'member-joined:%'
     ORDER BY seq`,
    [chatId],
  )
  return rows
}

async function join(chatId: string, ...userIds: string[]): Promise<void> {
  for (const userId of userIds) await database.query('SELECT chat.insert_group_member($1,$2)', [chatId, userId])
}

describe('#6386 入群灰字(对着真库跑)', () => {
  it('群里进来一个人 → 一行「X 加入了群聊」,入群者 id 编在 client_message_id', () => inRollback(async () => {
    const room = await seedRoom('a1')
    expect(await joinNotices(room.group)).toEqual([])

    await join(room.group, room.alice)

    const [notice, ...rest] = await joinNotices(room.group)
    expect(rest).toEqual([])
    expect(notice!.content).toBe('Alice 加入了群聊')
    expect(notice!.sender_user_id).toBeNull()
    expect(notice!.client_message_id).toBe(`member-joined:${notice!.id}:${room.alice}`)
  }))

  it('进来两个人 → 两行,各自带自己的 id', () => inRollback(async () => {
    const room = await seedRoom('a2')
    await join(room.group, room.alice, room.bob)
    const notices = await joinNotices(room.group)
    expect(notices.map((notice) => notice.client_message_id.split(':')[2])).toEqual([room.alice, room.bob])
  }))

  it('建群时直接写进去的初始成员不发;调用方说不提示的不发;之后从入口进来的照发', () => inRollback(async () => {
    const room = await seedRoom('a3')
    const fresh = uid('a3', 12)
    await database.query(
      `INSERT INTO chat.chats (id, kind, name, creator_user_id) VALUES ($1,'group','新群',$2)`,
      [fresh, room.owner],
    )
    await database.query(
      `INSERT INTO chat.chat_members (chat_id, user_id, role) VALUES ($1,$2,'owner'),($1,$3,'member')`,
      [fresh, room.owner, room.alice],
    )
    expect(await joinNotices(fresh)).toEqual([])

    await database.query('SELECT chat.insert_group_member($1,$2,$3,false)', [fresh, room.agent, 'passive'])
    expect(await joinNotices(fresh)).toEqual([])

    // 正对照:同一个群、同一个事务里,从入口进来就发。
    await join(fresh, room.bob)
    expect((await joinNotices(fresh)).map((notice) => notice.content)).toEqual(['Bob 加入了群聊'])
  }))

  it('私聊不发', () => inRollback(async () => {
    const room = await seedRoom('a4')
    const dm = uid('a4', 13)
    await database.query(
      `INSERT INTO chat.chats (id, kind, name, creator_user_id, created_at) VALUES ($1,'dm',NULL,$2, now() - interval '1 hour')`,
      [dm, room.owner],
    )
    await join(dm, room.alice)
    expect(await joinNotices(dm)).toEqual([])
    // 正对照:同一个人进群是发的。
    await join(room.group, room.alice)
    expect(await joinNotices(room.group)).toHaveLength(1)
  }))

  it('本来就在群里的不再发一行', () => inRollback(async () => {
    const room = await seedRoom('a5')
    await join(room.group, room.alice)
    await join(room.group, room.alice, room.bob)
    const notices = await joinNotices(room.group)
    expect(notices.map((notice) => notice.content)).toEqual(['Alice 加入了群聊', 'Bob 加入了群聊'])
  }))

  it('入群灰字不唤醒 agent;点名这个 agent 的系统消息照常唤醒它', () => inRollback(async () => {
    const room = await seedRoom('a6')
    await join(room.group, room.agent)
    await join(room.group, room.alice)
    const notices = await joinNotices(room.group)
    // agent 自己入群那一行 + Alice 入群那一行
    expect(notices).toHaveLength(2)
    const { rows: woken } = await database.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM chat.message_agent_wakes WHERE message_id = ANY($1::text[])`,
      [notices.map((notice) => notice.id)],
    )
    expect(woken[0]!.n).toBe(0)

    // 正对照:一条点名这个 agent 的系统消息(同样无发送者),照常唤醒它。
    // (#6860 起没点名的无发送者系统行一律不唤醒,入群灰字是其中一种,见 undirectedSystemNoticeNoWake6860。)
    const other = uid('a6', 31)
    await database.query(
      `INSERT INTO chat.messages (id, chat_id, sender_user_id, content, content_type, to_user_ids, client_message_id)
       VALUES ($1,$2,NULL,'别的系统事件','system',ARRAY[$3],'other:' || $1)`,
      [other, room.group, room.agent],
    )
    const { rows: control } = await database.query<{ agent_user_id: string }>(
      `SELECT agent_user_id FROM chat.message_agent_wakes WHERE message_id = $1`,
      [other],
    )
    expect(control).toEqual([{ agent_user_id: room.agent }])
  }))
})

/** 群里开出的一条话题,群主在里面说过一句;Alice 和 agent 已在群里、还没进话题。 */
async function seedTopic(tag: string): Promise<Room & { topic: string }> {
  const room = await seedRoom(tag)
  const topic = uid(tag, 14)
  const source = uid(tag, 21)
  // 话题要 agent 的主人也在来源群里(chat.enroll_topic_agent_owner)。
  await database.query('UPDATE identity.users SET owner_user_id = $1 WHERE id = $2', [room.owner, room.agent])
  await join(room.group, room.alice)
  await database.query('SELECT chat.insert_group_member($1,$2,$3,false)', [room.group, room.agent, 'active'])
  await database.query(
    `INSERT INTO chat.messages (id, chat_id, sender_user_id, content, content_type) VALUES ($1,$2,$3,'源消息','text')`,
    [source, room.group, room.owner],
  )
  await database.query(
    `INSERT INTO chat.chats (id, kind, name, creator_user_id, source_chat_id, source_message_id, created_at)
     VALUES ($1,'topic','话题',$2,$3,$4, now() - interval '1 hour')`,
    [topic, room.owner, room.group, source],
  )
  await database.query(`INSERT INTO chat.chat_members (chat_id, user_id, role) VALUES ($1,$2,'owner')`, [topic, room.owner])
  await database.query(
    `INSERT INTO chat.messages (id, chat_id, sender_user_id, content, content_type) VALUES ($1,$2,$3,'话题里的第一句','text')`,
    [uid(tag, 22), topic, room.owner],
  )
  return { ...room, topic }
}

async function topicNotices(chatId: string): Promise<Notice[]> {
  const { rows } = await database.query<Notice>(
    `SELECT id, content, client_message_id, sender_user_id FROM chat.messages
     WHERE chat_id = $1 AND content_type = 'system' AND client_message_id LIKE 'topic-member-joined:%'
     ORDER BY seq`,
    [chatId],
  )
  return rows
}

/** 以某人的身份读他在话题列表、会话行、未读里看得到的东西。 */
async function seenBy(viewer: string, group: string, topic: string) {
  await database.query("SELECT set_config('request.jwt.claims',$1,true)", [JSON.stringify({ sub: viewer, role: 'authenticated' })])
  const listed = await database.query<{ message_count: string; last_message_at: string }>(
    'SELECT message_count, last_message_at::text AS last_message_at FROM chat.list_topics_of_chat($1) WHERE chat_id = $2', [group, topic])
  const line = await database.query<{ last_message_at: string; last_message_preview: string }>(
    'SELECT last_message_at::text AS last_message_at, last_message_preview FROM chat.chats WHERE id = $1', [topic])
  const preview = await database.query<{ preview: string | null }>(
    "SELECT preview->>'preview' AS preview FROM chat_private.list_previews_of($1, ARRAY[$2])", [viewer, topic])
  const unread = await database.query('SELECT unread_count, addressed_count FROM chat.list_unread_locators($1)', [topic])
  // 客户端直接调的预览读:以 authenticated 身份跑,顺带验它执行得了那个判定函数。
  await database.query('SET LOCAL ROLE authenticated')
  const hydrated = await database.query<{ preview: string }>('SELECT preview FROM chat.list_chat_previews(ARRAY[$1])', [topic])
  await database.query('RESET ROLE')
  return { listed: listed.rows[0], line: line.rows[0], preview: preview.rows[0]?.preview, unread: unread.rows, hydrated: hydrated.rows[0]?.preview }
}

/** 这条话题往来源群的会话列表频道发过几次「有新消息」。 */
async function heads(group: string, topic: string): Promise<number> {
  // 事件平时在提交时发出;这里整条用例回滚,所以当场发。
  await database.query('SET CONSTRAINTS chat.message_marks_number, chat.message_events_ev_pending IMMEDIATE')
  await database.query('SET CONSTRAINTS chat.message_marks_number, chat.message_events_ev_pending DEFERRED')
  const { rows } = await database.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM realtime.messages WHERE topic = $1 AND event = 'head' AND payload->>'topic_id' = $2`,
    [`chat:${group}:head`, topic],
  )
  return rows[0]!.n
}

describe('拉进话题也有这一行,且只是时间线上的一行', () => {
  it('人和 agent 各一行「X 加入了话题」', () => inRollback(async () => {
    const room = await seedTopic('b1')
    await join(room.topic, room.alice, room.agent)
    const notices = await topicNotices(room.topic)
    expect(notices.map((notice) => notice.content)).toEqual(['Alice 加入了话题', 'Claude 5 加入了话题'])
    expect(notices.map((notice) => notice.client_message_id)).toEqual(
      notices.map((notice, i) => `topic-member-joined:${notice.id}:${[room.alice, room.agent][i]}`))
    expect(notices.every((notice) => notice.sender_user_id === null)).toBe(true)
  }))

  it('不进回复数、不换最后一条、不发列表事件、不涨未读、不唤醒 agent', () => inRollback(async () => {
    const room = await seedTopic('b2')
    await join(room.topic, room.agent)
    const before = await seenBy(room.owner, room.group, room.topic)
    const headsBefore = await heads(room.group, room.topic)
    // 正对照:话题里那句话算一条、是最后一条、发过列表事件;群主拉进来的 agent 那一行不在其中。
    expect(before.listed!.message_count).toBe('1')
    expect(before.preview).toBe('话题里的第一句')
    expect(headsBefore).toBe(1)

    await join(room.topic, room.alice)

    expect(await topicNotices(room.topic)).toHaveLength(2)
    const after = await seenBy(room.owner, room.group, room.topic)
    expect(after.listed).toEqual(before.listed)
    expect(after.line).toEqual(before.line)
    expect(after.preview).toBe(before.preview)
    expect(before.hydrated).toBe('话题里的第一句')
    expect(after.hydrated).toBe(before.hydrated)
    // agent 的会话列表另算最后一条(跳过回合失败那类),同样不认这一行。
    await database.query("SELECT set_config('request.jwt.claims',$1,true)", [JSON.stringify({ sub: room.agent, role: 'authenticated' })])
    const mine = await database.query<{ preview: string }>(
      'SELECT last_message_preview AS preview FROM chat.list_my_chats_as($1) WHERE chat_id = $2',
      [room.agent, room.topic])
    expect(mine.rows).toEqual([{ preview: '话题里的第一句' }])
    expect(after.unread).toEqual([])
    expect(await heads(room.group, room.topic)).toBe(headsBefore)
    const { rows } = await database.query<{ wakes: boolean }>(
      `SELECT chat.message_wakes_agent($2, 'active', NULL, 'topic', m.sender_user_id, false, false, m.to_user_ids, m.is_whisper,
         NULL, m.client_message_id) AS wakes
         FROM chat.messages m WHERE m.chat_id = $1 AND m.client_message_id LIKE 'topic-member-joined:%:' || $3`,
      [room.topic, room.agent, room.alice],
    )
    expect(rows).toEqual([{ wakes: false }])
  }))

  it('来源群里的人经 add_topic_members 拉人进话题:各一行;群外的人拉不了、也拉不进群外的', () => inRollback(async () => {
    const room = await seedTopic('b4')
    const add = async (as: string, ...users: string[]) => {
      await database.query("SELECT set_config('request.jwt.claims',$1,true)", [JSON.stringify({ sub: as, role: 'authenticated' })])
      await database.query('SAVEPOINT add_topic')
      try {
        await database.query('SELECT chat.add_topic_members($1,$2)', [room.topic, users])
        return null
      } catch (error) {
        await database.query('ROLLBACK TO SAVEPOINT add_topic')
        return (error as Error).message
      }
    }
    // bob 没进来源群。
    expect(await add(room.bob, room.alice)).toBe('actor_not_member')
    expect(await add(room.owner, room.bob)).toBe('not_in_source_line')
    expect(await topicNotices(room.topic)).toEqual([])

    expect(await add(room.owner, room.alice, room.agent)).toBeNull()
    expect((await topicNotices(room.topic)).map((notice) => notice.content)).toEqual(['Alice 加入了话题', 'Claude 5 加入了话题'])
    // 已经在话题里的不再发,群外的人也借不了这条路。
    expect(await add(room.owner, room.alice)).toBeNull()
    expect(await add(room.bob, room.alice)).toBe('actor_not_member')
    expect(await topicNotices(room.topic)).toHaveLength(2)
  }))

  it('这次加的函数只开该开的口子', async () => {
    const { rows } = await database.query<{ role: string; helper: boolean; add: boolean }>(
      `SELECT role, has_function_privilege(role, 'chat_private.is_topic_join_notice(text,text)', 'EXECUTE') AS helper,
              has_function_privilege(role, 'chat.add_topic_members(text,text[])', 'EXECUTE') AS add
         FROM unnest(ARRAY['anon','authenticated','service_role']) role`)
    expect(rows).toEqual([
      { role: 'anon', helper: false, add: false },
      // list_chat_previews 以调用者身份读,authenticated 要能执行这个判定。
      { role: 'authenticated', helper: true, add: true },
      { role: 'service_role', helper: false, add: false },
    ])
  })

  it('靠发言或被 @ 进话题的不发', () => inRollback(async () => {
    const room = await seedTopic('b3')
    await database.query(
      `INSERT INTO chat.messages (id, chat_id, sender_user_id, content, content_type, to_user_ids)
       VALUES ($1,$2,$3,'看一下','text',ARRAY[$4])`,
      [uid('b3', 23), room.topic, room.alice, room.agent],
    )
    const { rows } = await database.query<{ n: number }>(
      'SELECT count(*)::int AS n FROM chat.active_members WHERE chat_id = $1 AND user_id = ANY($2)', [room.topic, [room.alice, room.agent]])
    expect(rows[0]!.n).toBe(2)
    expect(await topicNotices(room.topic)).toEqual([])
  }))
})
