import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { Client } from 'pg'
import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from 'vitest'
import { rewindLaterReleases } from '../../support/opsRollback'

// 20261220150000_read_rule_one_door: chat.history_floor is the one rule for "can this actor read this chat". A read that
// cannot be answered says why (GCR01) instead of answering empty, and an agent is judged by its own seat, never by its
// owner's. Each case owns a transaction on a disposable loopback database.
let db: Client
let owner: string, outsider: string, ownersAgent: string, seatedAgent: string, group: string, line: string, topic: string

async function as(jwt: string, sql: string, values: unknown[] = []) {
  await db.query('SET LOCAL ROLE authenticated')
  await db.query("SELECT set_config('request.jwt.claims',$1,true)", [JSON.stringify({ sub: jwt, role: 'authenticated' })])
  const rows = (await db.query(sql, values)).rows
  await db.query('RESET ROLE')
  return rows
}
async function refused(jwt: string, sql: string, values: unknown[] = []) {
  await db.query('SAVEPOINT refused')
  try { await as(jwt, sql, values) } catch (error) {
    await db.query('ROLLBACK TO SAVEPOINT refused')
    await db.query('RESET ROLE')
    const { code, hint, message } = error as { code: string, hint: string, message: string }
    return { code, hint, message }
  }
  throw new Error('Expected a refusal')
}

// The six reads that answer about one chat. `as` is the actor the client passes (an agent through its owner's token).
const reads = {
  topics: (chat: string, actor: string | null) => ['SELECT * FROM chat.list_topics_of_chat($1,$2)', [chat, actor]],
  history: (chat: string, actor: string | null) => ['SELECT * FROM chat.message_history_as($1,$2)', [chat, actor]],
  search: (chat: string, actor: string | null) => ["SELECT * FROM chat.message_search_as($1,'plan',$2)", [chat, actor]],
  byId: (chat: string, actor: string | null) => ["SELECT * FROM chat.messages_by_id_as($1,'#1',$2)", [actor, chat]],
  members: (chat: string, actor: string | null) => ['SELECT * FROM chat.list_member_ids($1,$2)', [chat, actor]],
  facts: (chat: string, actor: string | null) => ['SELECT * FROM chat.chat_facts($1,$2)', [chat, actor]],
} as const
const groupRefusal = 'You are not a member of "Work room", so you cannot read its messages, topics or members. Ask an owner or admin of "Work room" to add you.'
const topicRefusal = 'You cannot read the topic "Plan topic": you are not a member of "Work room", the group it grew out of. Ask an owner or admin of "Work room" to add you.'
// Said to a caller who cannot read the chat either: the same words whether the chat exists or not, and no name.
const unnamedRefusal = 'You cannot read this chat: it does not exist, or you are not a member of it.'

beforeAll(async () => {
  const url = new URL(process.env.GUGU_INTEGRATION_DATABASE_URL ?? '')
  if (!['postgres:', 'postgresql:'].includes(url.protocol) || !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)) {
    throw new Error('readRuleOneDoor requires disposable loopback PostgreSQL')
  }
  db = new Client({ connectionString: url.href }); await db.connect()
})
afterAll(async () => { await db?.end() })
beforeEach(async () => {
  await db.query('BEGIN')
  ;[owner, outsider, ownersAgent, seatedAgent, group, line, topic] = Array.from({ length: 7 }, randomUUID)
  for (const id of [owner, outsider]) await db.query(`INSERT INTO auth.users(id,aud,role,email,raw_app_meta_data,raw_user_meta_data,created_at,updated_at)
    VALUES($1,'authenticated','authenticated',$2,'{}','{}',now(),now())`, [id, `${id}@read-rule.invalid`])
  const device = 'read-rule-' + owner
  await db.query(`INSERT INTO identity.gugu_devices(device_id,user_id,label,hostname,platform) VALUES ($1,$2,'fixture','fixture','darwin')`, [device, owner])
  for (const [agent, name] of [[ownersAgent, 'Not seated'], [seatedAgent, 'Seated']]) {
    await db.query(`INSERT INTO identity.users(id,type,display_name,owner_user_id,device_id) VALUES ($1,'agent',$2,$3,$4)`, [agent, name, owner, device])
  }
  await db.query("INSERT INTO chat.chats(id,kind,name,creator_user_id) VALUES($1,'group','Work room',$2)", [group, owner])
  for (const [user, role] of [[owner, 'owner'], [seatedAgent, 'member']]) {
    await db.query('INSERT INTO chat.chat_members(chat_id,user_id,role) VALUES($1,$2,$3)', [group, user, role])
  }
  await db.query("INSERT INTO chat.messages(id,chat_id,sender_user_id,content) VALUES($1,$2,$3,'the plan')", [line, group, owner])
  await as(owner, 'SELECT * FROM chat.create_topic($1,$2,$3,NULL,NULL,$4)', [group, line, 'Plan topic', topic])
  await db.query("INSERT INTO chat.messages(id,chat_id,sender_user_id,content) VALUES($1,$2,$3,'the plan in the topic')", [randomUUID(), topic, owner])
})
afterEach(async () => { await db.query('ROLLBACK') })

it('an outsider and an agent whose owner alone is in the group are refused by every read; only the owner\'s agent is told the name and what to do', async () => {
  for (const [who, jwt, actor] of [['outsider', outsider, outsider], ['owner-only agent', owner, ownersAgent]] as const) {
    for (const [name, read] of Object.entries(reads)) {
      for (const [chat, named] of [[group, groupRefusal], [topic, topicRefusal]] as const) {
        const message = who === 'outsider' ? unnamedRefusal : named
        if (name === 'topics' && chat === topic) continue
        const [sql, values] = read(chat, actor)
        expect({ who, name, chat: chat === group ? 'group' : 'topic', ...await refused(jwt, sql, values) })
          .toEqual({ who, name, chat: chat === group ? 'group' : 'topic', code: 'GCR01', hint: 'chat_not_readable', message })
      }
    }
    // topic_source_state (no client caller) keeps answering no row, by the same rule.
    expect(await as(jwt, 'SELECT * FROM chat.topic_source_state($1,$2)', [topic, actor])).toEqual([])
  }
})

it('a caller who cannot read a chat cannot tell a private one from one that does not exist, by id or by number', async () => {
  const numbers = (await db.query<{ public_id: number }>('SELECT public_id FROM chat.chats WHERE id = ANY($1) ORDER BY kind', [[group, topic]])).rows
  const addresses = [group, topic, ...numbers.map((row) => String(row.public_id)), randomUUID(), '999999999', 'no-such-chat']
  for (const address of addresses) {
    for (const [sql, values] of [['SELECT * FROM chat.chat_facts($1,$2)', [address, outsider]],
      ['SELECT * FROM chat.message_history_as($1,$2)', [address, outsider]]] as const) {
      expect({ address, sql, ...await refused(outsider, sql, [...values]) })
        .toEqual({ address, sql, code: 'GCR01', hint: 'chat_not_readable', message: unnamedRefusal })
    }
  }
  // The owner's agent, refused the group, is told its name: its owner reads it already.
  expect((await refused(owner, 'SELECT * FROM chat.chat_facts($1,$2)', [String(numbers[0]!.public_id), ownersAgent])).message)
    .toBe(groupRefusal)
  // A chat that does not exist is unnamed for every caller.
  expect((await refused(owner, 'SELECT * FROM chat.chat_facts($1,$2)', ['999999999', ownersAgent])).message).toBe(unnamedRefusal)
})

it('an agent seated in the group but not in the topic reads the topic, its search, its members and the group\'s topics', async () => {
  const [listed] = await as(owner, 'SELECT * FROM chat.list_topics_of_chat($1,$2)', [group, seatedAgent])
  const history = await as(owner, 'SELECT content FROM chat.message_history_as($1,$2)', [topic, seatedAgent])
  expect({ id: listed.chat_id, count: Number(listed.message_count), seated: listed.is_participant })
    .toEqual({ id: topic, count: history.length, seated: false })
  expect(history.map(row => row.content)).toContain('the plan in the topic')
  expect(await as(owner, "SELECT * FROM chat.message_search_as($1,'plan',$2)", [topic, seatedAgent])).toHaveLength(1)
  expect(await as(owner, "SELECT * FROM chat.messages_by_id_as($1,'#1',$2)", [seatedAgent, topic])).toHaveLength(1)
  expect((await as(owner, 'SELECT * FROM chat.list_member_ids($1,$2)', [topic, seatedAgent])).map(row => row.user_id)).toContain(owner)
  expect((await as(owner, 'SELECT * FROM chat.chat_facts($1,$2)', [topic, seatedAgent]))[0]).toMatchObject({ kind: 'topic', source_chat_id: group })
  expect(await as(owner, 'SELECT state FROM chat.topic_source_state($1,$2)', [topic, seatedAgent])).toEqual([{ state: 'readable' }])
  // A search across chats is the agent's own chats; it is never refused.
  expect(await as(owner, "SELECT * FROM chat.message_search_as(NULL,'plan',$1)", [ownersAgent])).toEqual([])
})

const patched = ['chat.message_history_as(text,text,text,bigint,integer,bigint,bigint)',
  'chat.message_search_as(text,text,text,bigint,integer,text[],boolean,boolean,text[])', 'chat.messages_by_id_as(text,text,text)',
  'chat.list_topics_of_chat(text,text,text)', 'chat.list_member_ids(text,text)', 'chat.chat_facts(text,text)', 'chat.topic_source_state(text,text)']
const installed = async () => (await db.query(`SELECT p.oid::regprocedure::text AS fn, pg_get_functiondef(p.oid) AS body, p.proacl::text AS acl
  FROM pg_proc p WHERE p.oid = ANY($1::regprocedure[]) ORDER BY 1`, [patched])).rows
const release = () => readFileSync(new URL('../../../supabase/migrations/20261220150000_read_rule_one_door.sql', import.meta.url), 'utf8')

it('patches only the bodies it was written from and keeps every grant', async () => {
  for (const fn of patched) expect({ fn, acl: (await installed()).find(row => row.fn === fn)?.acl }).toMatchObject({ acl: expect.stringContaining('authenticated=X/') })
  await db.query('SAVEPOINT again')
  await expect(db.query(release())).rejects.toThrow(/already exists|unexpected definition/)
  await db.query('ROLLBACK TO SAVEPOINT again')
})

it('its rollback restores the earlier reads and grants; the release installs again', async () => {
  // Later releases patch these bodies too. Take them back first, so this release is compared with its own result.
  await rewindLaterReleases(db, '20261220150000_read_rule_one_door')
  const after = await installed()
  await rewindLaterReleases(db, { through: 'rollback-read-rule-one-door.sql' })
  // Before the release: the owner-only agent saw the group's topics and members, and history answered empty.
  expect(await as(owner, 'SELECT chat_id FROM chat.list_topics_of_chat($1,$2)', [group, ownersAgent])).toEqual([{ chat_id: topic }])
  expect(await as(owner, 'SELECT * FROM chat.message_history_as($1,$2)', [group, ownersAgent])).toEqual([])
  expect((await db.query("SELECT to_regprocedure('chat_private.require_readable(text,text)') AS fn")).rows[0].fn).toBeNull()
  for (const row of await installed()) expect({ fn: row.fn, acl: row.acl }).toEqual({ fn: row.fn, acl: after.find(a => a.fn === row.fn)!.acl })
  await db.query(release())
  expect(await installed()).toEqual(after)
})
