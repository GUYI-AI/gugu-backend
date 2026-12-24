import { randomUUID } from 'node:crypto'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

// These are read/routing contracts, not snapshots of function bodies. Each case
// owns a transaction on a disposable loopback database and retains normal traffic
// as a positive control. The failure prose is deliberately identical to a normal
// message: only the existing turn-failure: marker may decide visibility.
let db: pg.Client
beforeAll(async () => {
  const url = new URL(process.env.GUGU_INTEGRATION_DATABASE_URL ?? '')
  if (!['postgres:', 'postgresql:'].includes(url.protocol)
    || !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)) {
    throw new Error('agentFailureVisibility requires disposable loopback PostgreSQL')
  }
  db = new pg.Client({ connectionString: url.href })
  await db.connect()
})
afterAll(async () => { await db?.end() })

type Room = { owner: string; author: string; reader: string; chat: string; device: string }
async function fixture(body: (room: Room) => Promise<void>) {
  await db.query('BEGIN')
  try {
    const room: Room = { owner: randomUUID(), author: randomUUID(), reader: randomUUID(), chat: randomUUID(), device: randomUUID() }
    await db.query(`INSERT INTO auth.users(id,aud,role,email,raw_app_meta_data,raw_user_meta_data,created_at,updated_at)
      VALUES ($1,'authenticated','authenticated',$2,'{}','{}',now(),now())`, [room.owner, `${room.owner}@failure.example.invalid`])
    await db.query(`INSERT INTO identity.users(id,type,display_name) VALUES ($1,'human','Failure fixture owner')
      ON CONFLICT(id) DO UPDATE SET display_name=EXCLUDED.display_name`, [room.owner])
    await db.query(`INSERT INTO identity.gugu_devices(device_id,user_id,label,hostname,platform)
      VALUES ($1,$2,'Failure fixture','failure-fixture','darwin')`, [room.device, room.owner])
    for (const agent of [room.author, room.reader]) {
      await db.query(`INSERT INTO identity.users(id,type,display_name,owner_user_id,device_id,desired_status)
        VALUES ($1,'agent','Failure fixture agent',$2,$3,'online')`, [agent, room.owner, room.device])
    }
    await db.query(`INSERT INTO chat.chats(id,kind,name,creator_user_id) VALUES ($1,'group','Failure fixture',$2)`, [room.chat, room.owner])
    await db.query(`INSERT INTO chat.chat_members(chat_id,user_id,role) VALUES ($1,$2,'owner')`, [room.chat, room.owner])
    for (const agent of [room.author, room.reader]) {
      await db.query(`INSERT INTO chat.chat_members(chat_id,user_id,role,listen_mode,notification_level)
        VALUES ($1,$2,'member','active','all')`, [room.chat, agent])
    }
    await db.query(`SELECT set_config('request.jwt.claims',$1,true)`, [JSON.stringify({ sub: room.owner, role: 'authenticated' })])
    await body(room)
    await db.query('SET CONSTRAINTS ALL IMMEDIATE')
  } finally { await db.query('ROLLBACK') }
}

async function message(room: Room, options: {
  failure?: boolean; reply?: string; to?: string[]; thread?: string; root?: boolean; marker?: string
} = {}) {
  const id = randomUUID()
  const marker = options.marker ?? (options.failure ? `turn-failure:${id}:network` : id)
  // An agent's ordinary unaddressed message says '{}' (20261220120000); a failure row may leave it NULL.
  await db.query(`INSERT INTO chat.messages(id,chat_id,sender_user_id,content,content_type,client_message_id,
    reply_to_message_id,to_user_ids,thread_root_id,is_thread_root)
    VALUES ($1,$2,$3,'failure visibility needle',$4,$5,$6,$7,$8,$9)`, [
    id, room.chat, room.author, options.failure ? 'system' : 'text', marker,
    options.reply ?? null, options.to ?? (marker.startsWith('turn-failure:') ? null : []), options.thread ?? null, options.root ?? false,
  ])
  return id
}
async function asReader<T>(query: string, params: unknown[]) {
  await db.query('SAVEPOINT reader_scope')
  try {
    await db.query('SET LOCAL ROLE authenticated')
    const result = await db.query<T & pg.QueryResultRow>(query, params)
    await db.query('RESET ROLE')
    await db.query('RELEASE SAVEPOINT reader_scope')
    return result
  } catch (error) {
    await db.query('ROLLBACK TO SAVEPOINT reader_scope')
    await db.query('RELEASE SAVEPOINT reader_scope')
    throw error
  }
}
async function history(room: Room, actor: string, thread: string | null = null) {
  return (await asReader<{ id: string }>('SELECT id FROM chat.message_history_as($1,$2,$3,NULL,100)', [room.chat, actor, thread])).rows.map(row => row.id)
}

async function notificationFixture(body: (room: Room, peer: string, source: string) => Promise<void>) {
  await fixture(async room => {
    const peer = randomUUID()
    await db.query('INSERT INTO auth.users(id,email) VALUES($1,$2)', [peer, `${peer}@failure.example.invalid`])
    await db.query(`INSERT INTO identity.users(id,type,display_name) VALUES($1,'human','Failure source author') ON CONFLICT DO NOTHING`, [peer])
    await db.query(`INSERT INTO chat.chat_members(chat_id,user_id,role) VALUES($1,$2,'member')`, [room.chat, peer])
    const source = await message({ ...room, author: peer })
    await body(room, peer, source)
  })
}
async function streamed(peer: string, ids: string[]) {
  return (await db.query<{ message_id: string }>('SELECT message_id FROM chat.message_calls WHERE message_id=ANY($2::text[]) AND (user_id=$1 OR user_id=\'*\' AND chat_id IN (SELECT chat_id FROM chat.active_members WHERE user_id=$1)) ORDER BY id', [peer, ids])).rows
}
async function notificationState(id: string, peer: string) {
  return {
    calls: (await db.query<{ user_id: string; reason: string }>(
      'SELECT user_id,reason FROM chat.message_call_rows(ARRAY[$1]) ORDER BY user_id', [id])).rows,
    // The call rows a notification service reads for this person: named directly, or @all in a chat they belong to.
    stream: (await streamed(peer, [id])).map(row => row.message_id),
  }
}

describe('failure reply references do not implicitly call people in groups', () => {
  it.each(['group', 'topic'])('%s retains the source reference without a call or a call stream row', async kind => notificationFixture(async (room, peer, source) => {
    if (kind === 'topic') {
      const topic = randomUUID()
      await db.query(`INSERT INTO chat.chats(id,kind,name,creator_user_id,source_chat_id,source_message_id)
        VALUES($1,'topic','Failure notification topic',$2,$3,$4)`, [topic, room.owner, room.chat, source])
      await db.query(`INSERT INTO chat.chat_members(chat_id,user_id,role)
        SELECT $1,user_id,role FROM chat.chat_members WHERE chat_id=$2`, [topic, room.chat])
      room = { ...room, chat: topic }
      source = await message({ ...room, author: peer })
    }
    const failed = await message(room, { failure: true, reply: source })
    expect((await db.query('SELECT reply_to_message_id FROM chat.messages WHERE id=$1', [failed])).rows).toEqual([{ reply_to_message_id: source }])
    expect(await notificationState(failed, peer)).toEqual({ calls: [], stream: [] })
  }))

  it('uses the existing explicit recipient for the first addressed failure only', async () => notificationFixture(async (room, peer, source) => {
    await db.query('UPDATE chat.messages SET to_user_ids=ARRAY[$2] WHERE id=$1', [source, room.author])
    const first = await message(room, { failure: true, reply: source, to: [peer] })
    expect(await notificationState(first, peer)).toEqual({ calls: [{ user_id: peer, reason: 'named' }], stream: [first] })
    // A restarted host reads the persisted incident and omits recipients on its
    // next row. Updating/moving a row and the later compact recovery add no call.
    await db.query(`UPDATE chat.messages SET content='updated failure',created_at=now()+interval '1 second' WHERE id=$1`, [first])
    const repeated = await message(room, { failure: true, reply: source })
    const merged = await message(room, { failure: true })
    for (const id of [repeated, merged]) expect(await notificationState(id, peer)).toEqual({ calls: [], stream: [] })
    expect(await streamed(peer, [first, repeated, merged])).toEqual([{ message_id: first }])
  }))

  it('leaves ordinary replies unchanged', async () => notificationFixture(async (room, peer, source) => {
    const normal = await message(room, { reply: source })
    expect(await notificationState(normal, peer)).toEqual({ calls: [{ user_id: peer, reason: 'reply' }], stream: [normal] })
  }))

  it.each(['named', 'everyone'])('leaves ordinary %s calls unchanged', async mode => notificationFixture(async (room, peer) => {
    const normal = await message(room, { to: [mode === 'named' ? peer : '*'] })
    expect(await notificationState(normal, peer)).toEqual({ calls: [{ user_id: mode === 'named' ? peer : '*', reason: mode }], stream: [normal] })
  }))

  it('leaves whisper recipients unchanged even for a marked row', async () => notificationFixture(async (room, peer, source) => {
    const failed = await message(room, { failure: true, reply: source, to: [peer] })
    await db.query('UPDATE chat.messages SET is_whisper=true WHERE id=$1', [failed])
    expect(await notificationState(failed, peer)).toEqual({ calls: [{ user_id: peer, reason: 'named' }], stream: [failed] })
  }))

  it('leaves direct-conversation failure reminders unchanged', async () => notificationFixture(async (room, peer, source) => {
    await db.query(`UPDATE chat.chats SET kind='dm' WHERE id=$1`, [room.chat])
    const failed = await message(room, { failure: true, reply: source })
    const state = await notificationState(failed, peer)
    expect(state.calls).toContainEqual({ user_id: peer, reason: 'reply' })
    expect(state.stream).toEqual([failed])
  }))

  it('keeps old clients’ unaddressed, unquoted failure rows silent and human-visible', async () => notificationFixture(async (room, peer) => {
    const legacy = await message(room, { failure: true })
    expect(await notificationState(legacy, peer)).toEqual({ calls: [], stream: [] })
    expect(await history(room, room.owner)).toContain(legacy)
  }))
})

describe('Agent failure rows stay human-visible and outside Agent context', () => {
  it.each(['history', 'search', 'by-id', 'by-seq'] as const)('%s hides only marked rows for an Agent, never for its owner', async (entry) => fixture(async room => {
    const normal = await message(room)
    const failed = await message(room, { failure: true })
    const failureSeq = (await db.query<{ seq: string }>('SELECT seq FROM chat.messages WHERE id=$1', [failed])).rows[0]!.seq
    async function read(actor: string, id = failed) {
      if (entry === 'history') return history(room, actor)
      if (entry === 'search') return (await asReader<{ id: string }>('SELECT id FROM chat.message_search_as($1,$2,$3,NULL,100)', [room.chat, 'needle', actor])).rows.map(row => row.id)
      return (await asReader<{ id: string }>('SELECT id FROM chat.messages_by_id_as($1,$2,$3)', [actor, entry === 'by-seq' && id === failed ? `#${failureSeq}` : id, room.chat])).rows.map(row => row.id)
    }
    expect(await read(room.reader)).not.toContain(failed)
    expect(await read(room.owner)).toContain(failed)
    expect(await read(room.reader, normal)).toContain(normal)
  }))

  it('filters before history pagination and includes ordinary system messages', async () => fixture(async room => {
    const normal = await message(room)
    await message(room, { failure: true })
    const page = await asReader<{ id: string }>('SELECT id FROM chat.message_history_as($1,$2,NULL,NULL,1)', [room.chat, room.reader])
    expect(page.rows.map(row => row.id)).toEqual([normal])
    const system = await message(room, { failure: true, marker: 'ordinary-system-notice' })
    expect(await history(room, room.reader)).toContain(system)
  }))

  it('does not treat failure prose or a marker fragment as a failure', async () => fixture(async room => {
    const normal = await message(room)
    const fragment = await message(room, { failure: true, marker: 'ordinary:turn-failure:not-a-failure' })
    expect(await history(room, room.reader)).toEqual([fragment, normal])
  }))

  it('keeps Agent thread history and bootstrap free of failures', async () => fixture(async room => {
    const root = await message(room, { root: true })
    const normal = await message(room, { thread: root })
    const failed = await message(room, { thread: root, failure: true })
    expect(await history(room, room.reader, root)).toEqual([normal])
    expect(await history(room, room.owner, root)).toContain(failed)
    const bootstrap = await asReader<{ content: string; seq: string }>('SELECT * FROM identity.get_thread_messages($1,$2,40)', [room.chat, root])
    expect(bootstrap.rows).toHaveLength(2)
  }))

  it('recognizes a marked thread row independently of its content type', async () => fixture(async room => {
    const root = await message(room, { root: true })
    await message(room, { thread: root, marker: 'turn-failure:legacy-thread:network' })
    expect((await asReader('SELECT * FROM identity.get_thread_messages($1,$2,40)', [room.chat, root])).rows).toHaveLength(1)
    expect(await history(room, room.reader, root)).toEqual([])
    expect(await history(room, room.owner, root)).toHaveLength(1)
  }))

  it('removes failures from an Agent conversation preview while leaving the human preview alone', async () => fixture(async room => {
    const normal = await message(room)
    await db.query(`UPDATE chat.messages SET content='normal preview' WHERE id=$1`, [normal])
    await message(room, { failure: true })
    const preview = async (actor: string) => (await asReader<{ last_message_preview: string }>(
      'SELECT last_message_preview FROM chat.list_my_chats_as($1) WHERE chat_id=$2', [actor, room.chat])).rows[0]!.last_message_preview
    expect(await preview(room.reader)).toBe('normal preview')
    expect(await preview(room.owner)).toBe('failure visibility needle')
  }))

  it('never wakes another Agent for a marked failure, even with explicit addressees and an Agent reply target', async () => fixture(async room => {
    const source = await message({ ...room, author: room.reader })
    const failed = await message(room, { failure: true, reply: source, to: [room.reader, '*'] })
    const wakes = async (id: string) => (await db.query<{ agent_user_id: string }>(
      'SELECT agent_user_id FROM chat.message_agent_wakes WHERE message_id=$1', [id])).rows.map(row => row.agent_user_id)
    expect(await wakes(failed)).toEqual([])
    expect((await db.query(`SELECT 1 FROM identity.gugu_device_commands WHERE type='agent.deliver' AND payload->>'message_id'=$1`, [failed])).rows).toEqual([])
    const normal = await message(room, { reply: source, to: [room.reader] })
    expect(await wakes(normal)).toContain(room.reader)
  }))

  it('also excludes legacy failure wakes from unread pulls and boot scans', async () => fixture(async room => {
    const failed = await message(room, { failure: true })
    await db.query('INSERT INTO chat.message_agent_wakes(message_id,agent_user_id) VALUES($1,$2)', [failed, room.reader])
    const pull = async () => (await asReader<{ id: string }>('SELECT id FROM identity.pull_agent_inbox_v2($1,$2,NULL,80)', [room.reader, room.chat])).rows.map(row => row.id)
    expect(await pull()).not.toContain(failed)
    expect((await asReader<{ agent_user_id: string }>('SELECT * FROM identity.agents_with_inbox($1)', [[room.reader]])).rows).toEqual([])
    const normal = await message(room, { to: [room.reader] })
    expect(await pull()).toContain(normal)
    expect((await asReader<{ agent_user_id: string }>('SELECT * FROM identity.agents_with_inbox($1)', [[room.reader]])).rows).toEqual([{ agent_user_id: room.reader }])
  }))

  it('does not smuggle failure content through a later ordinary message reply preview', async () => fixture(async room => {
    const failed = await message(room, { failure: true })
    const reply = await message(room, { reply: failed, to: [room.reader] })
    const pulled = await asReader<{ id: string; reply_to_content: string | null }>('SELECT id,reply_to_content FROM identity.pull_agent_inbox_v2($1,$2,NULL,80)', [room.reader, room.chat])
    expect(pulled.rows.find(row => row.id === reply)?.reply_to_content).toBeNull()
    const preview = await db.query('SELECT * FROM chat.message_reply_preview_row($1,$2)', [failed, room.reader])
    expect(preview.rows).toEqual([])
    expect((await db.query('SELECT * FROM chat.message_reply_preview_row($1,$2)', [failed, room.owner])).rows).toHaveLength(1)
    const commands = await db.query<{ payload: { reply_to_content?: string } }>(`SELECT payload FROM identity.gugu_device_commands WHERE type='agent.deliver' AND payload->>'message_id'=$1`, [reply])
    expect(commands.rows).toHaveLength(1)
    expect(commands.rows[0]!.payload.reply_to_content).toBeUndefined()
  }))

  it('keeps failure rows out of Agent activity metadata while keeping normal events', async () => fixture(async room => {
    const normal = await message(room)
    const failed = await message(room, { failure: true })
    const events = async (actor: string) => (await asReader<{ page: { events: Array<{ message_id: string }> } }>(
      `SELECT chat.activity_metadata_as($1,now()-interval '1 day',now()+interval '1 day',$2,0,NULL,100) AS page`, [actor, room.chat])).rows[0]!.page.events.map(row => row.message_id)
    expect(await events(room.reader)).not.toContain(failed)
    expect(await events(room.reader)).toContain(normal)
    expect(await events(room.owner)).toContain(failed)
  }))

  it('does not expose a topic source failure and counts only Agent-visible topic messages', async () => fixture(async room => {
    const source = await message(room, { failure: true })
    const topic = randomUUID()
    await db.query(`INSERT INTO chat.chats(id,kind,name,creator_user_id,source_chat_id,source_message_id)
      VALUES($1,'topic','Failure fixture topic',$2,$3,$4)`, [topic, room.owner, room.chat, source])
    await db.query(`INSERT INTO chat.chat_members(chat_id,user_id,role) VALUES($1,$2,'owner'),($1,$3,'member'),($1,$4,'member')`, [topic, room.owner, room.reader, room.author])
    const topicRoom = { ...room, chat: topic }
    await message(topicRoom)
    await message(topicRoom, { failure: true })
    expect((await asReader<{ state: string; preview: string | null }>('SELECT * FROM chat.topic_source_state($1,$2)', [topic, room.reader])).rows)
      .toEqual([{ state: 'unreadable', preview: null }])
    expect((await asReader<{ state: string; preview: string | null }>('SELECT * FROM chat.topic_source_state($1,$2)', [topic, room.owner])).rows)
      .toEqual([{ state: 'readable', preview: 'failure visibility needle' }])
    const count = async (actor: string) => Number((await asReader<{ message_count: string }>('SELECT message_count FROM chat.list_topics_of_chat($1,$2,$3)', [room.chat, actor, topic])).rows[0]!.message_count)
    expect(await count(room.reader)).toBe(1)
    expect(await count(room.owner)).toBe(2)
  }))

  it('retains ownership and whisper boundaries for normal traffic', async () => fixture(async room => {
    const normal = await message(room)
    const foreign = randomUUID()
    await db.query(`SELECT set_config('request.jwt.claims',$1,true)`, [JSON.stringify({ sub: foreign, role: 'authenticated' })])
    await expect(history(room, room.reader)).rejects.toThrow(/not allowed/i)
    await db.query(`SELECT set_config('request.jwt.claims',$1,true)`, [JSON.stringify({ sub: room.owner, role: 'authenticated' })])
    await db.query(`UPDATE chat.messages SET is_whisper=true,to_user_ids=ARRAY[$2] WHERE id=$1`, [normal, room.owner])
    expect(await history(room, room.reader)).toEqual([])
    expect(await history(room, room.owner)).toEqual([normal])
  }))
})
