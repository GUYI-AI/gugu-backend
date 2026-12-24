import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { Client } from 'pg'
import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from 'vitest'
import { rewindLaterReleases } from '../../support/opsRollback'

// 20261219188000_topic_source_not_system: a system line cannot be the source of a topic, and a topic opened without a
// source has none (NULL): no message carries its card, its opening line alone says it was opened. Each case owns a
// transaction on a disposable loopback database.
let db: Client
let owner: string, reader: string, agent: string, group: string, anchor: string
const signature = 'chat.create_topic(text,text,text,text[],text,text)'

async function as(actor: string, sql: string, values: unknown[] = []) {
  await db.query('SET LOCAL ROLE authenticated')
  await db.query("SELECT set_config('request.jwt.claims',$1,true)", [JSON.stringify({ sub: actor, role: 'authenticated' })])
  const rows = (await db.query(sql, values)).rows
  await db.query('RESET ROLE')
  return rows
}
async function denied(actor: string, sql: string, values: unknown[] = []) {
  await db.query('SAVEPOINT denied')
  try { await as(actor, sql, values) } catch (error) {
    await db.query('ROLLBACK TO SAVEPOINT denied')
    await db.query('RESET ROLE')
    return (error as Error).message
  }
  throw new Error('Expected rejection')
}
async function open(source: string | null, { actor = owner, asUser = null as string | null, id = null as string | null, name = null as string | null } = {}) {
  return (await as(actor, 'SELECT * FROM chat.create_topic($1,$2,$3,NULL,$4,$5)', [group, source, name, asUser, id]))[0]
}
async function openingLines(topic: string) {
  return (await db.query('SELECT id, chat_id, sender_user_id, content, content_type FROM chat.messages WHERE client_message_id=$1', ['topic-opened:' + topic])).rows
}

beforeAll(async () => {
  const url = new URL(process.env.GUGU_INTEGRATION_DATABASE_URL ?? '')
  if (!['postgres:', 'postgresql:'].includes(url.protocol) || !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)) {
    throw new Error('topicSourceNotSystem requires disposable loopback PostgreSQL')
  }
  db = new Client({ connectionString: url.href }); await db.connect()
})
afterAll(async () => { await db?.end() })
beforeEach(async () => {
  await db.query('BEGIN')
  ;[owner, reader, agent, group, anchor] = Array.from({ length: 5 }, randomUUID)
  for (const id of [owner, reader]) await db.query(`INSERT INTO auth.users(id,aud,role,email,raw_app_meta_data,raw_user_meta_data,created_at,updated_at)
    VALUES($1,'authenticated','authenticated',$2,'{}','{}',now(),now())`, [id, `${id}@topic-source.invalid`])
  await db.query("UPDATE identity.users SET display_name='Owner' WHERE id=$1", [owner])
  const device = 'topic-source-' + owner
  await db.query(`INSERT INTO identity.gugu_devices(device_id,user_id,label,hostname,platform) VALUES ($1,$2,'fixture','fixture','darwin')`, [device, owner])
  await db.query(`INSERT INTO identity.users(id,type,display_name,owner_user_id,device_id) VALUES ($1,'agent','Helper',$2,$3)`, [agent, owner, device])
  await db.query("INSERT INTO chat.chats(id,kind,name,creator_user_id) VALUES($1,'group','Topic source fixture',$2)", [group, owner])
  for (const [user, role] of [[owner, 'owner'], [reader, 'member'], [agent, 'member']]) {
    await db.query('INSERT INTO chat.chat_members(chat_id,user_id,role) VALUES($1,$2,$3)', [group, user, role])
  }
  await db.query("INSERT INTO chat.messages(id,chat_id,sender_user_id,content) VALUES($1,$2,$3,'Send a file: 413')", [anchor, group, reader])
})
afterEach(async () => { await db.query('ROLLBACK') })

it('refuses a system line as the source, an opening line of another topic included, and still opens from a message', async () => {
  const first = await open(anchor, { asUser: agent })
  const [notice] = await openingLines(first.chat_id)
  expect(notice).toMatchObject({ chat_id: group, content_type: 'system', content: 'Helper 开了话题:Send a file: 413' })
  const join = randomUUID()
  await db.query("INSERT INTO chat.messages(id,chat_id,sender_user_id,content,content_type) VALUES($1,$2,$3,'Reader joined','system')", [join, group, reader])
  for (const source of [notice.id, join]) {
    for (const asUser of [null, agent]) {
      expect(await denied(owner, 'SELECT * FROM chat.create_topic($1,$2,NULL,NULL,$3)', [group, source, asUser]))
        .toBe('A system notice cannot be the source of a topic; open the topic without a source instead')
    }
  }
  const second = await open(anchor, { name: 'Upload limit' })
  expect(second).toMatchObject({ source_chat_id: group, source_message_id: anchor, name: 'Upload limit' })
  // A person opening from a message writes no opening line: the card under the message says it.
  expect(await openingLines(second.chat_id)).toEqual([])
})

it('a topic opened without a source has no source; its opening line alone says it was opened, for a person and an Agent', async () => {
  for (const [source, asUser, sender, lead] of [[null, null, owner, 'Owner'], ['', agent, agent, 'Helper']] as const) {
    const topic = await open(source, { asUser, name: 'Release notes' })
    expect(topic).toMatchObject({ source_chat_id: group, source_message_id: null, name: 'Release notes', creator_user_id: sender })
    expect(await openingLines(topic.chat_id)).toEqual([expect.objectContaining({ chat_id: group, sender_user_id: sender, content: `${lead} 开了话题:Release notes`, content_type: 'system' })])
    // Listed like any topic of the group, with no source; its source state says it has none (not a deleted one).
    expect((await as(reader, 'SELECT chat_id, source_message_id FROM chat.list_topics_of_chat($1)', [group])).find(row => row.chat_id === topic.chat_id))
      .toEqual({ chat_id: topic.chat_id, source_message_id: null })
    expect((await as(reader, 'SELECT * FROM chat.topic_source_state($1)', [topic.chat_id]))[0]).toEqual({ state: 'none', preview: null })
    // The owner's conversation list and sync snapshot carry the topic with no source.
    expect((await as(owner, 'SELECT chat FROM chat.list_rows($1)', [[topic.chat_id]]))[0]?.chat)
      .toMatchObject({ id: topic.chat_id, source_chat_id: group, source_message_id: null })
    const snapshot = (await as(owner, 'SELECT chat.sync_snapshot(false) AS s'))[0].s as { chats: Array<{ id: string }> }
    expect(snapshot.chats.find(chat => chat.id === topic.chat_id)).toMatchObject({ source_chat_id: group, source_message_id: null })
  }
  expect((await open(null)).name).toBe('话题')
  // A topic still needs its source chat.
  expect(await denied(owner, 'SELECT * FROM chat.create_topic(NULL,NULL)')).toMatch(/Source chat .* not found/)
})

it('a retry without a source converges on the same topic and opening line; the id cannot be reused with a source', async () => {
  const id = randomUUID()
  const first = await open(null, { id, name: 'Retry' })
  expect(await open(null, { id, name: 'Retry' })).toEqual(first)
  expect(await openingLines(id)).toHaveLength(1)
  expect(await denied(owner, 'SELECT * FROM chat.create_topic($1,$2,NULL,NULL,NULL,$3)', [group, anchor, id])).toMatch(/already used/)
  const sourced = randomUUID()
  await open(anchor, { id: sourced, asUser: agent })
  expect(await denied(owner, 'SELECT * FROM chat.create_topic($1,NULL,NULL,NULL,$2,$3)', [group, agent, sourced])).toMatch(/already used/)
})

// A row inserted directly, with its own public_id (no sequence call), from a system line: what create_topic refuses.
const insertTopic = (source: string): [string, unknown[]] => ["INSERT INTO chat.chats(id,public_id,kind,name,creator_user_id,source_chat_id,source_message_id) VALUES($1,$2,'topic','Direct',$3,$4,$5)",
  [randomUUID(), 900000000 + Math.floor(Math.random() * 99999999), owner, group, source]]
async function systemLine() {
  const id = randomUUID()
  await db.query("INSERT INTO chat.messages(id,chat_id,sender_user_id,content,content_type) VALUES($1,$2,$3,'Reader joined','system')", [id, group, reader])
  return id
}

it('opens a topic only through create_topic: a signed-in caller cannot insert a chats row itself', async () => {
  expect(await denied(owner, ...insertTopic(await systemLine()))).toMatch(/permission denied for table chats/)
  expect(await denied(owner, "INSERT INTO chat.chats(id,public_id,kind,name,creator_user_id) VALUES($1,$2,'group','Direct group',$3)", [randomUUID(), 900000001, owner]))
    .toMatch(/permission denied for table chats/)
})

it('keeps authenticated execution and stays closed to anonymous callers', async () => {
  for (const fn of [signature, 'chat.topic_source_state(text,text)']) {
    expect((await db.query("SELECT has_function_privilege('authenticated',$1,'EXECUTE') AS allowed", [fn])).rows[0].allowed).toBe(true)
    expect((await db.query("SELECT has_function_privilege('anon',$1,'EXECUTE') AS allowed", [fn])).rows[0].allowed).toBe(false)
  }
})

const release = () => readFileSync(new URL('../../../supabase/migrations/20261219188000_topic_source_not_system.sql', import.meta.url), 'utf8')
const installed = async () => (await db.query(`SELECT p.oid::regprocedure::text AS fn, pg_get_functiondef(p.oid) AS body,
  (SELECT array_agg(acl::text ORDER BY acl::text) FROM unnest(p.proacl) AS acl) AS acl
  FROM pg_proc p WHERE p.oid = ANY(ARRAY[$1::regprocedure, 'chat.topic_source_state(text,text)'::regprocedure]) ORDER BY 1`, [signature])).rows
const constraint = async () => (await db.query("SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conname='chats_topic_source_chk'")).rows[0].def
const directInsert = async () => (await db.query(`SELECT has_table_privilege('authenticated','chat.chats','INSERT') AS granted,
  (SELECT with_check FROM pg_policies WHERE schemaname='chat' AND tablename='chats' AND policyname='chats_insert_own') AS policy`)).rows[0]

it('replaces only the predecessor it was written from', async () => {
  await db.query('SAVEPOINT again')
  await expect(db.query(release())).rejects.toThrow(/is not the predecessor this release replaces/)
  await db.query('ROLLBACK TO SAVEPOINT again')
})

it('its rollback refuses while a topic has no source, then restores the writers, grants and constraint; the release installs again', async () => {
  // A later release patches chat.create_topic too (20261220120000), so the comparison is taken at this release.
  await rewindLaterReleases(db, '20261219188000_topic_source_not_system')
  const after = { functions: await installed(), constraint: await constraint(), direct: await directInsert() }
  await db.query('SAVEPOINT refused')
  await open(null)
  await expect(rewindLaterReleases(db, { through: 'rollback-topic-source-not-system.sql' })).rejects.toThrow(/1 topic\(s\) have no source/)
  await db.query('ROLLBACK TO SAVEPOINT refused')
  await rewindLaterReleases(db, { through: 'rollback-topic-source-not-system.sql' })
  const first = await open(anchor, { asUser: agent })
  const [notice] = await openingLines(first.chat_id)
  expect((await open(notice.id)).source_message_id).toBe(notice.id)
  expect(await denied(owner, 'SELECT * FROM chat.create_topic($1,NULL)', [group])).toMatch(/is not a live message/)
  expect(await constraint()).toMatch(/source_message_id IS NOT NULL\)\) OR/)
  // The direct insert is back as it was: a system line passes its policy, which is why the release closes it.
  await as(owner, ...insertTopic(await systemLine()))
  expect((await db.query("SELECT has_function_privilege('authenticated',$1,'EXECUTE') AS allowed", [signature])).rows[0].allowed).toBe(true)
  // The opened topics above came from a system line; the release does not move existing topics.
  await db.query(release())
  expect({ functions: await installed(), constraint: await constraint(), direct: await directInsert() }).toEqual(after)
})
