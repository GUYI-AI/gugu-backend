import { randomUUID } from 'node:crypto'
import { rewindLaterReleases } from '../../support/opsRollback'
import { Client } from 'pg'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'

/**
 * 20261206100000_message_search_kernel: one search for people and agents (every word, a sender filter, a group's
 * topics, stars), a person's own stars, and reading around a message.
 * Every case runs inside BEGIN...ROLLBACK.
 * Run: `GUGU_INTEGRATION_DATABASE_URL=postgresql://postgres:postgres@127.0.0.1:<port>/postgres pnpm exec vitest run messageSearchKernel`
 */
let database: Client

async function asUser(id: string) {
  await database.query('SET LOCAL role TO authenticated')
  await database.query("SELECT set_config('request.jwt.claims', $1, true)", [JSON.stringify({ sub: id, role: 'authenticated' })])
}
async function asService() { await database.query('RESET role') }
async function human(name: string): Promise<string> {
  await asService()
  const id = randomUUID()
  await database.query(`INSERT INTO auth.users (id,aud,role,email,raw_app_meta_data,raw_user_meta_data,created_at,updated_at)
    VALUES ($1,'authenticated','authenticated',$2,'{"provider":"email","providers":["email"]}','{}',now(),now())`, [id, `${id}@search-kernel.invalid`])
  await database.query(`INSERT INTO identity.users (id, type, display_name) VALUES ($1,'human',$2)
    ON CONFLICT (id) DO UPDATE SET display_name = EXCLUDED.display_name`, [id, name])
  return id
}
async function agentOf(owner: string): Promise<string> {
  await asService()
  const id = randomUUID(), device = randomUUID()
  await database.query("INSERT INTO identity.gugu_devices(device_id,user_id,label,hostname,platform) VALUES($1,$2,'Fixture','fixture','linux')", [device, owner])
  await database.query("INSERT INTO identity.users(id,type,display_name,owner_user_id,device_id) VALUES($1,'agent','Agent',$2,$3)", [id, owner, device])
  return id
}
async function groupWith(owner: string, members: string[]): Promise<string> {
  await asService()
  const id = randomUUID()
  await database.query(`INSERT INTO chat.chats (id, kind, name, creator_user_id) VALUES ($1,'group','kernel',$2)`, [id, owner])
  for (const user of [owner, ...members]) {
    await database.query('INSERT INTO chat.chat_members (chat_id,user_id,role) VALUES ($1,$2,$3)', [id, user, user === owner ? 'owner' : 'member'])
  }
  await database.query('UPDATE chat.chat_members SET hide_history_before = NULL WHERE chat_id = $1', [id])
  return id
}
async function topicOf(group: string, creator: string, sourceMessage: string): Promise<string> {
  await asService()
  const id = randomUUID()
  await database.query(`INSERT INTO chat.chats (id, kind, name, creator_user_id, source_chat_id, source_message_id) VALUES ($1,'topic','t',$2,$3,$4)`,
    [id, creator, group, sourceMessage])
  await database.query('INSERT INTO chat.chat_members (chat_id,user_id,role) VALUES ($1,$2,$3)', [id, creator, 'owner'])
  return id
}
let hour = 0
const nextAt = () => new Date(Date.parse('2026-11-01T00:00:00Z') + (hour++) * 3_600_000).toISOString()
async function say(chatId: string, sender: string, content: string,
  opts: { thread?: string; type?: string; to?: string[]; replyTo?: string } = {}): Promise<string> {
  await asService()
  const id = randomUUID()
  await database.query(`INSERT INTO chat.messages (id, chat_id, sender_user_id, content, content_type, created_at, thread_root_id, to_user_ids, reply_to_message_id)
    VALUES ($1,$2,$3,$4,$7,$5,$6,$8,$9)`, [id, chatId, sender, content, nextAt(), opts.thread ?? null, opts.type ?? 'text', opts.to ?? null, opts.replyTo ?? null])
  return id
}
/** An attachment message's body as the apps wrote it before folder files ([URL] line), and as they still parse it. */
const attachment = (name: string, mime: string, kind: 'image' | 'file') =>
  `[附件] ${name} (${mime})\n[URL] https://files.example/${name}\n[Size] 12\n[Kind] ${kind}`
type Hit = { id: string; chat_id: string; starred: boolean; mentions_reader: boolean }
async function search(actor: string, chat: string | null, args: Record<string, unknown> = {}, asAgentOf?: string): Promise<Hit[]> {
  // An agent's tools run on its owner's session and name the agent in p_as_user_id, as the MCP server does.
  await asUser(asAgentOf ?? actor)
  const all: Record<string, unknown> = { p_query: null, ...args }
  const names = Object.keys(all)
  const rows = (await database.query<Hit>(`SELECT id, chat_id, starred, mentions_reader FROM chat.message_search_as(p_chat_id => $1, p_as_user_id => $2`
    + names.map((name, i) => `, ${name} => $${i + 3}`).join('') + ')', [chat, asAgentOf ? actor : null, ...names.map((name) => all[name])])).rows
  await asService()
  return rows
}
const ids = (rows: Array<{ id: string }>) => rows.map((row) => row.id)
async function star(person: string, message: string, on = true) {
  await asUser(person)
  await database.query('SELECT chat.message_star_set($1, $2)', [message, on])
  await asService()
}
async function refused(run: () => Promise<unknown>): Promise<string> {
  await database.query('SAVEPOINT refused')
  try { await run(); return 'not refused' } catch (error) { return (error as Error).message } finally {
    await database.query('ROLLBACK TO SAVEPOINT refused')
    await asService()
  }
}

beforeAll(async () => {
  const url = new URL(process.env.GUGU_INTEGRATION_DATABASE_URL ?? process.env.GUGU_DATABASE_URL ?? '')
  if (!['postgres:', 'postgresql:'].includes(url.protocol) || !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) {
    throw new Error('messageSearchKernel.test requires a loopback PostgreSQL database')
  }
  database = new Client({ connectionString: url.href })
  await database.connect()
})
afterAll(async () => { await database?.end() })
beforeEach(async () => { await database.query('BEGIN') })
afterEach(async () => { if (database) { try { await asService() } finally { await database.query('ROLLBACK') } } })

describe('words', () => {
  it('finds messages with every word in any order; a quoted phrase as written; OR, - and quotes are plain text', async () => {
    const ada = await human('Ada'), bob = await human('Bob')
    const room = await groupWith(ada, [bob])
    const both = await say(room, bob, '侧栏 折叠 to fix the avatar')
    const apart = await say(room, bob, 'the avatar is wrong when 侧栏 is 折叠')
    await say(room, bob, 'only 侧栏 here')
    const orText = await say(room, bob, 'kiwi OR melon -seed "quoted"')
    expect(ids(await search(ada, room, { p_query: '折叠 侧栏' })).sort()).toEqual([both, apart].sort())
    expect(ids(await search(ada, room, { p_query: '"侧栏 折叠"' }))).toEqual([both])
    expect(ids(await search(ada, room, { p_query: 'OR' }))).toEqual([orText])
    expect(ids(await search(ada, room, { p_query: '-seed' }))).toEqual([orText])
    // A quoted word is a phrase of one word: the quotes in the message are not part of the match.
    expect(ids(await search(ada, room, { p_query: '"quoted"' }))).toEqual([orText])
    expect(ids(await search(ada, room, { p_query: 'kiwi melon' }))).toEqual([orText])
  })
})

describe('sender', () => {
  it('filters by sender on the server, with no words too, beyond the newest 100', async () => {
    const ada = await human('Ada'), bob = await human('Bob'), cy = await human('Cy')
    const room = await groupWith(ada, [bob, cy])
    const fromCy = await say(room, cy, 'old note from cy')
    for (let i = 0; i < 120; i++) await say(room, bob, 'filler ' + i)
    expect(ids(await search(ada, room, { p_from: [cy] }))).toEqual([fromCy])
    expect(ids(await search(ada, room, { p_query: 'note', p_from: [cy] }))).toEqual([fromCy])
    expect(ids(await search(ada, room, { p_query: 'note', p_from: [bob] }))).toEqual([])
  })
})

describe('kinds', () => {
  it('filters by kind on the server, with no words too, beyond the newest 100; a mention calls the reader', async () => {
    const ada = await human('Ada'), bob = await human('Bob')
    const room = await groupWith(ada, [bob])
    const picture = await say(room, bob, attachment('cat.png', 'image/png', 'image'), { type: 'attachment' })
    const video = await say(room, bob, attachment('demo.MP4', 'video/mp4', 'file'), { type: 'attachment' })
    const sheet = await say(room, bob, attachment('plan.xlsx', 'application/vnd.ms-excel', 'file'), { type: 'attachment' })
    const link = await say(room, bob, 'the plan is at https://example.com/plan')
    // An @ is the address in to_user_ids; the content holds only the name.
    const mention = await say(room, bob, '@Ada can you look', { to: [ada] })
    const mentionLink = await say(room, bob, '@Ada https://example.com/x', { to: [ada] })
    await say(room, bob, '@Bob not Ada', { to: [bob] })
    for (let i = 0; i < 120; i++) await say(room, bob, 'filler ' + i)
    expect(ids(await search(ada, room, { p_kinds: ['media'] })).sort()).toEqual([picture, video].sort())
    expect(ids(await search(ada, room, { p_kinds: ['file'] }))).toEqual([sheet])
    expect(ids(await search(ada, room, { p_kinds: ['link'] }))).toEqual([mentionLink, link])
    expect(ids(await search(ada, room, { p_kinds: ['mention'] }))).toEqual([mentionLink, mention])
    // Every kind asked for holds: a mention with a link; a message is never both a file and a link.
    expect(ids(await search(ada, room, { p_kinds: ['mention', 'link'] }))).toEqual([mentionLink])
    expect(ids(await search(ada, room, { p_kinds: ['file', 'link'] }))).toEqual([])
    expect(ids(await search(ada, room, { p_query: 'plan', p_kinds: ['link'] }))).toEqual([link])
    expect(ids(await search(ada, room, { p_from: [bob], p_kinds: ['file'] }))).toEqual([sheet])
    expect(await refused(() => search(ada, room, { p_kinds: ['gif'] }))).toContain('p_kinds takes')
  })

  it('a mention is a message that calls the reader by name, @all or a reply, with words in any language; not a direct chat\'s every message', async () => {
    const ada = await human('Ada'), bob = await human('Bob')
    const room = await groupWith(ada, [bob])
    const named = await say(room, bob, '@Ada 加了 3 条', { to: [ada] })
    const everyone = await say(room, bob, '@all 加了 一条', { to: ['*'] })
    const asked = await say(room, ada, 'ship it?')
    const reply = await say(room, bob, '加了 tests', { replyTo: asked })
    await say(room, bob, '加了 nobody named')
    // Ada's own @all calls Bob, not Ada.
    const adaAll = await say(room, ada, '@all 加了 mine', { to: ['*'] })
    for (let i = 0; i < 120; i++) await say(room, bob, 'filler ' + i)
    expect(ids(await search(ada, room, { p_kinds: ['mention'] }))).toEqual([reply, everyone, named])
    expect(ids(await search(ada, null, { p_kinds: ['mention'] }))).toEqual([reply, everyone, named])
    expect(ids(await search(ada, null, { p_query: '加了', p_kinds: ['mention'] }))).toEqual([reply, everyone, named])
    expect(ids(await search(ada, room, { p_query: '加了 3', p_kinds: ['mention'] }))).toEqual([named])
    expect(ids(await search(bob, room, { p_kinds: ['mention'] }))).toEqual([adaAll])
    // Every row says whether it calls the reader, by the same rule as the filter (the apps rank by it).
    for (const reader of [ada, bob]) {
      const all = await search(reader, room, { p_query: '加了' })
      expect(ids(all.filter((row) => row.mentions_reader))).toEqual(ids(await search(reader, room, { p_query: '加了', p_kinds: ['mention'] })))
      expect(all.length).toBeGreaterThan(all.filter((row) => row.mentions_reader).length)
    }
    // A direct chat calls its other member with every message (the unread count); that is not a mention.
    await database.query('INSERT INTO identity.friendships (user_a_id,user_b_id) VALUES (LEAST($1::text,$2::text),GREATEST($1::text,$2::text))', [ada, bob])
    const dm = randomUUID()
    await database.query(`INSERT INTO chat.chats (id, kind, creator_user_id) VALUES ($1,'dm',$2)`, [dm, ada])
    for (const user of [ada, bob]) await database.query('INSERT INTO chat.chat_members (chat_id,user_id,role) VALUES ($1,$2,$3)', [dm, user, 'member'])
    await database.query('UPDATE chat.chat_members SET hide_history_before = NULL WHERE chat_id = $1', [dm])
    await say(dm, bob, '加了 in private')
    const dmNamed = await say(dm, bob, '@Ada 加了 by name', { to: [ada] })
    expect(ids(await search(ada, dm, { p_kinds: ['mention'] }))).toEqual([dmNamed])
  })

  it('an agent\'s mention is a directed message that wakes it, not one it hears by listening', async () => {
    const ada = await human('Ada'), bob = await human('Bob')
    const agent = await agentOf(ada)
    const room = await groupWith(ada, [bob])
    // Active: every undirected message from a person wakes it too (chat.message_agent_wakes); those are not mentions.
    await database.query(`INSERT INTO chat.chat_members (chat_id,user_id,role,listen_mode) VALUES ($1,$2,'member','active')`, [room, agent])
    await database.query('UPDATE chat.chat_members SET hide_history_before = NULL WHERE chat_id = $1', [room])
    const heard = await say(room, bob, '加了 for whoever listens')
    const named = await say(room, bob, '@Agent 加了 one', { to: [agent] })
    const toAda = await say(room, bob, '@Ada 加了 not the agent', { to: [ada] })
    const everyone = await say(room, bob, '@all 加了 two', { to: ['*'] })
    const own = await say(room, agent, 'done', { to: [bob] })
    const reply = await say(room, bob, '加了 thanks', { replyTo: own })
    for (let i = 0; i < 120; i++) await say(room, bob, 'filler ' + i)
    const wakes = (await database.query('SELECT message_id FROM chat.message_agent_wakes WHERE agent_user_id = $1', [agent])).rows.map((row) => row.message_id)
    expect(wakes, 'listening wakes the agent on the undirected message').toContain(heard)
    expect(ids(await search(agent, room, { p_kinds: ['mention'] }, ada))).toEqual([reply, everyone, named])
    expect(ids(await search(agent, null, { p_kinds: ['mention'] }, ada))).toEqual([reply, everyone, named])
    expect(ids(await search(agent, null, { p_query: '加了', p_kinds: ['mention'] }, ada))).toEqual([reply, everyone, named])
    const heardAll = await search(agent, room, { p_query: '加了' }, ada)
    expect(ids(heardAll.filter((row) => row.mentions_reader))).toEqual([reply, everyone, named])
    expect(heardAll.find((row) => row.id === heard)?.mentions_reader).toBe(false)
    // The owner is not the agent: of these, Ada is called by her own @ and the @all.
    expect(ids(await search(ada, room, { p_query: '加了', p_kinds: ['mention'] }))).toEqual([everyone, toAda])
  })
})

describe('topics', () => {
  it('a group search includes its topics, newest first across them; without topics, or paging by seq, only the group', async () => {
    const ada = await human('Ada'), bob = await human('Bob'), eve = await human('Eve')
    const room = await groupWith(ada, [bob])
    const source = await say(room, bob, 'kiwi in the group')
    const topic = await topicOf(room, bob, source)
    const inTopic = await say(topic, bob, 'kiwi in the topic')
    const elsewhere = await groupWith(eve, [])
    await topicOf(elsewhere, eve, await say(elsewhere, eve, 'kiwi elsewhere'))
    expect((await search(ada, room, { p_query: 'kiwi' })).map((row) => [row.id, row.chat_id])).toEqual([[inTopic, topic], [source, room]])
    expect(ids(await search(ada, room, { p_query: 'kiwi', p_with_topics: false }))).toEqual([source])
    expect(ids(await search(ada, room, { p_query: 'kiwi', p_before_seq: 1_000_000 }))).toEqual([source])
    // Searching every chat includes the topics of the reader's chats, not anyone else's.
    expect(ids(await search(ada, null, { p_query: 'kiwi' }))).toEqual([inTopic, source])
  })
})

describe('stars', () => {
  it('signals each change only on the private bus of the person who starred the message', async () => {
    const ada = await human('Ada'), bob = await human('Bob')
    const room = await groupWith(ada, [bob])
    const message = await say(room, bob, 'Review this page')
    const topic = (id: string) => `gugu:user:${id}:events`
    const signals = async () => (await database.query(
      "SELECT topic, private FROM realtime.messages WHERE event = 'star_changed' AND topic = ANY($1::text[])",
      [[topic(ada), topic(bob)]])).rows
    const hint = { topic: topic(ada), private: true }
    await star(ada, message)
    await star(ada, message)
    expect(await signals()).toEqual([hint])
    await star(ada, message, false)
    await star(ada, message, false)
    expect(await signals()).toEqual([hint, hint])
  })

  it('a person stars what they can read; only they and their agent see it, and the agent only where it can read', async () => {
    const ada = await human('Ada'), bob = await human('Bob')
    const adaAgent = await agentOf(ada), bobAgent = await agentOf(bob)
    const shared = await groupWith(ada, [bob, adaAgent, bobAgent])
    const private_ = await groupWith(ada, [])
    const one = await say(shared, bob, 'plan kiwi')
    await say(shared, bob, 'plan melon')
    const hidden = await say(private_, ada, 'plan secret')
    await star(ada, one)
    await star(ada, hidden)
    expect(ids(await search(ada, null, { p_starred: true }))).toEqual([hidden, one])
    expect(ids(await search(ada, shared, { p_query: 'plan', p_starred: true }))).toEqual([one])
    expect((await search(ada, shared, { p_query: 'plan' })).map((row) => row.starred)).toEqual([false, true])
    // Ada's agent reads Ada's stars, on messages it can see only.
    expect(ids(await search(adaAgent, null, { p_starred: true }, ada))).toEqual([one])
    // Bob, and Bob's agent, do not see Ada's stars.
    expect(await search(bob, null, { p_starred: true })).toEqual([])
    expect(await search(bobAgent, null, { p_starred: true }, bob)).toEqual([])
    expect((await search(bob, shared, { p_query: 'plan kiwi' }))[0]?.starred).toBe(false)
    await star(ada, one, false)
    expect(ids(await search(ada, null, { p_starred: true }))).toEqual([hidden])
  })

  it('only a person stars, only what they can read, and nobody reads the table directly', async () => {
    const ada = await human('Ada'), eve = await human('Eve')
    const adaAgent = await agentOf(ada)
    const room = await groupWith(ada, [adaAgent])
    const message = await say(room, ada, 'hello')
    expect(await refused(() => star(adaAgent, message))).toContain('Only a person stars messages')
    expect(await refused(() => star(eve, message))).toContain('you can read')
    await star(ada, message)
    await asUser(ada)
    expect(await refused(() => database.query('SELECT * FROM chat.message_stars'))).toContain('permission denied')
  })
})

describe('global word relevance before the result limit', () => {
  it('keeps legacy desktop and MCP pages newest first; only the new desktop excludes notices', async () => {
    const ada = await human('Ada'), bob = await human('Bob'), agent = await agentOf(ada)
    const room = await groupWith(ada, [bob, agent])
    const notices = []
    for (let i = 0; i < 100; i++) notices.unshift(await say(room, bob, 'Codex 1 加入了群聊', { type: 'system' }))
    const body = await say(room, bob, 'CodexCLI')
    const args = { p_query: 'Codex', p_limit: 100 }
    const newest = [body, ...notices.slice(0, 99)]
    expect(ids(await search(ada, null, args))).toEqual(newest)
    expect(ids(await search(agent, null, { ...args, p_limit: 101 }, ada))).toEqual(newest)
    expect(ids(await search(ada, null, { ...args, p_kinds: ['non_system', 'relevance'] }))).toEqual([body])
    expect(ids(await search(agent, null, { ...args, p_kinds: ['relevance'] }, ada))).toEqual(notices)

    // Compare entire rows in RPC order. Text keeps bigint and timestamp precision across the JS boundary.
    const legacyPages = async () => {
      await asUser(ada)
      const pages = []
      for (const actor of [null, agent]) {
        for (const limit of [null, 0, 1, 20, 99, 100, 101, 1000]) {
          const { rows } = await database.query(`SELECT to_jsonb(m)::text AS hit
            FROM chat.message_search_as(NULL, 'Codex', p_as_user_id => $1, p_limit => $2) WITH ORDINALITY m
            ORDER BY m.ordinality`, [actor, limit])
          expect(rows).toHaveLength(Math.min(100, Math.max(1, limit ?? 20)))
          pages.push({ actor, limit, rows })
        }
      }
      await asService()
      return pages
    }
    const current = await legacyPages()
    // Restore the pre-relevance reader only inside this test's rolled-back transaction.
    await rewindLaterReleases(database, '20261215130000')
    expect(current).toEqual(await legacyPages())
  })

  it('filters notices in the scoped walk, indexed tail, and star, sender and kind searches', async () => {
    const ada = await human('Ada'), bob = await human('Bob'), room = await groupWith(ada, [bob])
    const body = await say(room, bob, 'https://example.org/rareword')
    const notice = await say(room, bob, 'https://example.org/rareword', { type: 'system' })
    await star(ada, body)
    await star(ada, notice)
    for (let i = 0; i < 66; i++) await say(room, bob, 'notification', { type: 'system' })
    const opts = { p_limit: 1, p_kinds: ['non_system'] }
    for (const chat of [room, null]) {
      for (const extra of [{ p_query: 'rareword' }, { p_starred: true }, { p_from: [bob] }, { p_kinds: ['link', 'non_system'] }]) {
        expect(ids(await search(ada, chat, { ...opts, ...extra }))).toEqual([body])
      }
    }
    expect(ids(await search(ada, room, opts))).toEqual([body])
  })

  it('retains the strongest of 101 matches even if its entire group predates the newest 100', async () => {
    const ada = await human('Ada'), bob = await human('Bob')
    const quiet = await groupWith(ada, [bob]), busy = await groupWith(ada, [bob])
    const best = await say(quiet, bob, 'the deploy is done')
    const weak = Array.from({ length: 100 }, () => randomUUID())
    await database.query(`INSERT INTO chat.messages (id, chat_id, sender_user_id, content, content_type, created_at)
      SELECT x.id, $1, $2, 'redeployed again', 'text', m.created_at + x.n * interval '1 second'
      FROM unnest($3::text[]) WITH ORDINALITY AS x(id, n), chat.messages m WHERE m.id = $4`, [busy, bob, weak, best])
    const newest = weak.reverse()
    expect(ids(await search(ada, null, { p_query: 'deploy', p_kinds: ['relevance'], p_limit: 100 }))).toEqual([best, ...newest.slice(0, 99)])
    expect(ids(await search(ada, null, { p_query: 'deploy', p_kinds: ['relevance'], p_limit: 1 }))).toEqual([best])
    expect(ids(await search(ada, null, { p_query: '', p_limit: 1 }))).toEqual([newest[0]])
  })

  it('does not cut off an older exact hit when the leading candidates are filtered out or partial', async () => {
    const ada = await human('Ada'), bob = await human('Bob'), room = await groupWith(ada, [bob])
    const best = await say(room, bob, 'stable API')
    for (let i = 0; i < 6; i++) await say(room, bob, 'capillary')
    const args = { p_query: 'API', p_kinds: ['relevance'], p_limit: 1 }
    expect(ids(await search(ada, null, args))).toEqual([best])
    for (let i = 0; i < 6; i++) await say(room, ada, 'API')
    expect(ids(await search(ada, null, { ...args, p_from: [bob] }))).toEqual([best])
  })

  it('scores a broadcast in a topic absent from the leading batch, using the parent membership', async () => {
    const ada = await human('Ada'), bob = await human('Bob')
    const quiet = await groupWith(bob, [ada]), busy = await groupWith(bob, [ada])
    const topic = await topicOf(quiet, bob, await say(quiet, bob, 'thread'))
    const best = await say(topic, bob, '@all PR', { to: ['*'] })
    const latest = []
    for (let i = 0; i < 6; i++) latest.push(await say(busy, bob, '@Ada APR', { to: [ada] }))
    const args = { p_query: 'PR', p_kinds: ['mention', 'relevance'], p_limit: 1 }
    expect(ids(await search(ada, null, args))).toEqual([best])
    expect(ids(await search(ada, null, { ...args, p_with_topics: false }))).toEqual(latest.slice(-1))
  })

  it('keeps ties beyond the first batch for the seq tie-breaker', async () => {
    const ada = await human('Ada'), bob = await human('Bob'), room = await groupWith(ada, [bob])
    const rows = Array.from({ length: 12 }, () => randomUUID())
    await database.query(`INSERT INTO chat.messages (id, chat_id, sender_user_id, content, content_type, created_at)
      SELECT id, $1, $2, '相同', 'text', now() FROM unnest($3::text[]) WITH ORDINALITY x(id, n) ORDER BY n`,
    [room, bob, rows])
    expect(ids(await search(ada, null, { p_query: '相同', p_kinds: ['relevance'], p_limit: 2 }))).toEqual(rows.slice(-2).reverse())
  })

  it('ranks a global page even with one membership; scoped pages still follow seq', async () => {
    const ada = await human('Ada'), bob = await human('Bob'), room = await groupWith(ada, [bob])
    const word = await say(room, bob, 'https://x.test/ＤＥＰＬＯＹ')
    const longer = await say(room, bob, 'https://x.test/redeployed')
    const args = { p_query: 'deploy', p_kinds: ['link', 'relevance'], p_from: [bob], p_limit: 1 }
    expect(ids(await search(ada, null, args))).toEqual([word])
    expect(ids(await search(ada, room, args))).toEqual([longer])
    const { rows } = await database.query<{ seq: string }>('SELECT seq FROM chat.messages WHERE id = $1', [longer])
    expect(ids(await search(ada, room, { ...args, p_before_seq: rows[0]!.seq }))).toEqual([word])
    await star(ada, word)
    await star(ada, longer)
    expect(ids(await search(ada, null, { ...args, p_starred: true }))).toEqual([word])
  })

  it('ranks phrases, partial phrases and separate words, and weights mentions and pins before cutting', async () => {
    const ada = await human('Ada'), bob = await human('Bob')
    const room = await groupWith(ada, [bob]), pinned = await groupWith(ada, [bob])
    await database.query('UPDATE chat.chat_members SET is_pinned=true WHERE chat_id=$1 AND user_id=$2', [pinned, ada])
    const called = await say(room, bob, 'release notes', { to: [ada] })
    const close = await say(pinned, bob, 'release notes')
    const whole = await say(room, bob, 'rerelease notes, then Release Notes')
    const part = await say(room, bob, 'rerelease notes')
    const apart = await say(room, bob, 'notes on the release')
    const args = { p_query: 'release notes', p_kinds: ['relevance'] }
    expect(ids(await search(ada, null, args))).toEqual([called, close, whole, part, apart])
    expect(ids(await search(ada, null, { ...args, p_limit: 2 }))).toEqual([called, close])
  })

  it('scores an attachment on its caption as well as its name', async () => {
    const ada = await human('Ada'), bob = await human('Bob'), room = await groupWith(ada, [bob])
    const best = await say(room, bob, `${attachment('shot.png', 'image/png', 'image')}\n[Caption]\nthe deploy is done`, { type: 'attachment' })
    for (let i = 0; i < 3; i++) await say(room, bob, 'redeployed')
    expect(ids(await search(ada, null, { p_query: 'deploy', p_kinds: ['relevance'], p_limit: 1 }))).toEqual([best])
  })

  it('does not score a voice message on its duration', async () => {
    const ada = await human('Ada'), bob = await human('Bob'), room = await groupWith(ada, [bob])
    const best = await say(room, bob, '编号是 1492')
    await say(room, bob, '[附件] standup.webm (audio/webm)\n[语音] durationMs=1492\n[转写] 明天发版', { type: 'attachment' })
    expect(ids(await search(ada, null, { p_query: '1492', p_kinds: ['relevance'], p_limit: 1 }))).toEqual([best])
  })
})

describe('the newest-first walk', () => {
  /** count messages, oldest first, in one statement (short lock); the word in those whose position (0-based) passes hit; returns their ids. */
  async function bulk(chat: string | ((i: number) => string), sender: string, count: number, hit: (i: number) => boolean, word: string): Promise<string[]> {
    await asService()
    const chatOf = typeof chat === 'string' ? () => chat : chat
    const rows = Array.from({ length: count }, (_, i) => ({ id: randomUUID(), chat: chatOf(i), content: hit(i) ? `note ${i} ${word}` : `note ${i}`, at: nextAt() }))
    await database.query(`INSERT INTO chat.messages (id, chat_id, sender_user_id, content, content_type, created_at)
      SELECT r.id, r.chat, $1, r.content, 'text', r.at::timestamptz FROM jsonb_to_recordset($2::jsonb) AS r(id text, chat text, content text, at text)`,
    [sender, JSON.stringify(rows)])
    return rows.map((row) => row.id)
  }

  it('orders a group and its topics as one newest-first stream, past the first windows', async () => {
    const ada = await human('Ada'), bob = await human('Bob')
    const room = await groupWith(ada, [bob])
    const root = await say(room, bob, 'root')
    const t1 = await topicOf(room, bob, root), t2 = await topicOf(room, bob, root)
    // Interleave three chats; the word is in every 7th message, so a page of 20 needs about 140 rows: a second window.
    const made = await bulk((i) => [room, t1, t2][i % 3], bob, 300, (i) => i % 7 === 0, '栗子')
    const expected = made.filter((_, i) => i % 7 === 0).reverse().slice(0, 20)
    expect(ids(await search(ada, room, { p_query: '栗子' }))).toEqual(expected)
    // Every message has its row, in its group: a topic's is its source chat.
    expect((await database.query(`SELECT count(*)::int AS n FROM chat.message_search_docs o JOIN chat.messages m ON m.id = o.message_id
      WHERE o.group_id = $1 AND o.chat_id = m.chat_id AND o.created_at = m.created_at AND o.seq = m.seq AND o.body = m.content`, [room])).rows[0].n).toBe(301)
  })

  it('searches a message as it is now: edited words, comments added', async () => {
    const ada = await human('Ada'), bob = await human('Bob')
    const room = await groupWith(ada, [bob])
    const topic = await topicOf(room, bob, await say(room, bob, 'root'))
    const [kept] = await bulk(topic, bob, 1, () => true, '核桃')
    await asService()
    await database.query(`UPDATE chat.messages SET content = 'note 0 腰果' WHERE id = $1`, [kept])
    for (const scope of [room, topic, null]) {
      expect(ids(await search(ada, scope, { p_query: '腰果' }))).toEqual([kept])
      expect(ids(await search(ada, scope, { p_query: '核桃' }))).toEqual([])
    }
    await asService()
    await database.query(`UPDATE chat.messages SET annotations = '[{"number":1,"target":"note","comment":"开心果","promptText":"note"}]'::jsonb WHERE id = $1`, [kept])
    expect(ids(await search(ada, room, { p_query: '开心果' }))).toEqual([kept])
  })

  it('hands rare words to the index: none in the first window, or too few within the budget', async () => {
    const ada = await human('Ada'), bob = await human('Bob')
    const room = await groupWith(ada, [bob])
    const topic = await topicOf(room, bob, await say(room, bob, 'root'))
    // 700 messages: one hit 30 rows from the newest, so the first 64 rows project 1,280 reads for a page, over the
    // budget of 640; and one 680 rows from the newest, beyond the budget, which only the index reaches.
    const made = await bulk(topic, bob, 700, (i) => i === 19 || i === 669, '榛子')
    expect(ids(await search(ada, room, { p_query: '榛子' }))).toEqual([made[669], made[19]])
    // The only hit is old: the first 64 rows match nothing.
    const old = await bulk(room, bob, 100, (i) => i === 0, '松子')
    expect(ids(await search(ada, room, { p_query: '松子' }))).toEqual([old[0]])
    expect(ids(await search(ada, null, { p_query: '松子' }))).toEqual([old[0]])
  })

  it('across every chat, stops at the page and keeps the newest across groups', async () => {
    const ada = await human('Ada'), bob = await human('Bob')
    const first = await groupWith(ada, [bob]), second = await groupWith(ada, [bob])
    const older = [await say(second, bob, '核桃 a'), await say(second, bob, '核桃 b')]
    const newer = [] as string[]
    for (let i = 0; i < 25; i++) newer.push(await say(first, bob, `核桃 ${i}`))
    const late = await say(second, bob, '核桃 late')
    expect(ids(await search(ada, null, { p_query: '核桃' }))).toEqual([late, ...newer.slice(-19).reverse()])
    expect(ids(await search(ada, null, { p_query: '核桃', p_limit: 100 }))).toEqual([late, ...newer.slice().reverse(), ...older.slice().reverse()])
  })

  it('starred: reads the stars and checks the words on them', async () => {
    const ada = await human('Ada'), bob = await human('Bob')
    const room = await groupWith(ada, [bob])
    const hit = await say(room, bob, '杏仁 starred'), miss = await say(room, bob, 'starred only')
    await say(room, bob, '杏仁 not starred')
    await star(ada, hit); await star(ada, miss)
    expect(ids(await search(ada, room, { p_query: '杏仁', p_starred: true }))).toEqual([hit])
    expect(ids(await search(ada, null, { p_starred: true }))).toEqual([miss, hit])
  })
})

describe('message_history_as around and after', () => {
  const history = async (actor: string, chat: string, args: Record<string, unknown>) => {
    await asUser(actor)
    const names = Object.keys(args)
    const rows = (await database.query<{ id: string; seq: string }>(`SELECT id, seq FROM chat.message_history_as(p_chat_id => $1`
      + names.map((name, i) => `, ${name} => $${i + 2}`).join('') + ')', [chat, ...names.map((name) => args[name])])).rows
    await asService()
    return rows.map((row) => Number(row.seq))
  }
  const seqOf = async (id: string) => Number((await database.query<{ seq: string }>('SELECT seq FROM chat.messages WHERE id = $1', [id])).rows[0]!.seq)

  it('reads the messages around a seq, newest first, and the next ones after a seq', async () => {
    const ada = await human('Ada'), bob = await human('Bob')
    const room = await groupWith(ada, [bob])
    const sent: string[] = []
    for (let i = 0; i < 12; i++) sent.push(await say(room, bob, 'm' + i))
    const seqs = await Promise.all(sent.map(seqOf))
    expect(await history(ada, room, { p_around_seq: seqs[5], p_limit: 5 })).toEqual([seqs[7], seqs[6], seqs[5], seqs[4], seqs[3]])
    expect(await history(ada, room, { p_after_seq: seqs[9], p_limit: 5 })).toEqual([seqs[11], seqs[10]])
    expect(await history(ada, room, { p_before_seq: seqs[2], p_limit: 5 })).toEqual([seqs[1], seqs[0]])
    expect(await refused(() => history(ada, room, { p_before_seq: seqs[2], p_after_seq: seqs[1] }))).toContain('Give one of')
  })

  it('around a thread reply reads that thread', async () => {
    const ada = await human('Ada'), bob = await human('Bob')
    const room = await groupWith(ada, [bob])
    const root = await say(room, bob, 'root')
    await say(room, bob, 'main after root')
    const replies: string[] = []
    for (let i = 0; i < 3; i++) replies.push(await say(room, bob, 'reply ' + i, { thread: root }))
    const replySeqs = await Promise.all(replies.map(seqOf))
    expect(await history(ada, room, { p_around_seq: replySeqs[1], p_limit: 10 })).toEqual([...replySeqs].reverse())
  })
})

describe('global relevance: one whole-phrase definition', () => {
  // The level as installed before search_is_whole became its one definition (a plpgsql scan for a bounded literal).
  const BEFORE = String.raw`CREATE FUNCTION pg_temp.search_hit_level_before(p_text text, p_query text)
RETURNS integer LANGUAGE plpgsql IMMUTABLE STRICT PARALLEL SAFE SET search_path = '' AS $level$
DECLARE
    body text := lower(CASE WHEN p_text IS NFKC NORMALIZED THEN p_text ELSE normalize(p_text, NFKC) END);
    phrase text := btrim(regexp_replace(lower(normalize(p_query, NFKC)), '\s+', ' ', 'g'));
    needle text := regexp_replace(lower(upper(phrase)), '[[:space:][:punct:]]', '', 'g');
    folded text;
    pos integer;
    cursor_at integer := 1;
    -- Only Latin or numeric phrase edges require a boundary. Chinese words can abut other characters.
    edge constant text := '[a-z0-9À-ÖØ-öø-ɏḀ-ỿ[:digit:]]';
BEGIN
    IF needle = '' THEN RETURN 0; END IF;
    -- Squeezing whitespace cannot change a single-word match or its boundaries.
    IF strpos(phrase, ' ') > 0 THEN body := regexp_replace(body, '\s+', ' ', 'g'); END IF;
    -- A contiguous match for an already stripped needle survives stripping the body.
    folded := lower(upper(body));
    IF strpos(folded, needle) = 0 THEN
        folded := regexp_replace(folded, '[[:space:][:punct:]]', '', 'g');
    END IF;
    IF strpos(folded, needle) = 0 THEN
        RETURN CASE WHEN EXISTS (SELECT FROM unnest(string_to_array(phrase, ' ')) w
            WHERE strpos(folded, regexp_replace(lower(upper(w)), '[[:punct:]]', '', 'g')) = 0)
            THEN 0 ELSE 1 END;
    END IF;
    LOOP
        pos := strpos(substr(body, cursor_at), phrase);
        IF pos = 0 THEN RETURN 2; END IF;
        pos := pos + cursor_at - 1;
        IF (left(phrase, 1) !~ edge OR substr(body, pos - 1, 1) !~ '[[:alnum:]]')
           AND (right(phrase, 1) !~ edge OR substr(body, pos + length(phrase), 1) !~ '[[:alnum:]]')
        THEN RETURN 3; END IF;
        cursor_at := pos + 1;
    END LOOP;
END
$level$;`
  const texts = ['the deploy is done', 'redeployed again', 'deploy-ready', 'DEPLOY!', 'ＤＥＰＬＯＹ', 'deploy2', 'v2 deploy',
    'release notes v1.2', 'release   notes', 'release-notes', 'notes release', 'releasenotes', '回滚测试完成', '测试', '这是测试abc',
    'abc测试', 'c++ rocks', 'a.b.c', 'aXb', '[x] done', 'café crème', 'cafe', '42 items', '142', 'item42', 'v1.2.3', '',
    attachment('deploy.png', 'image/png', 'image') + '\n[Caption]\nship it', attachment('notes.txt', 'text/plain', 'file'),
    '[语音] durationMs=1200\n[转写] deploy now', '[附件] 测试.pdf (application/pdf)\n[Size] 12\n[Kind] file']
  const queries = ['deploy', 'Deploy', 'release notes', 'notes', '测试', '回滚', 'c++', 'a.b', '[x]', 'café', 'CAFÉ', '42', 'v1.2',
    'ship it', ' deploy ', '...', 'png', 'durationMs', 'image']

  it('scores every text and phrase exactly as the scan it replaces did', async () => {
    await database.query(BEFORE)
    const { rows } = await database.query(`SELECT t, q, pg_temp.search_hit_level_before(chat_private.search_rank_text(t), q) AS before,
        chat_private.search_hit_level(chat_private.search_rank_text(t), q) AS now
      FROM unnest($1::text[]) t, unnest($2::text[]) q`, [texts, queries])
    expect(rows).toHaveLength(texts.length * queries.length)
    expect(rows.filter((r) => r.before !== r.now)).toEqual([])
    expect(new Set(rows.map((r) => r.now))).toEqual(new Set([0, 1, 2, 3]))
  })

  it('ranks the same page as scoring every hit, with partial matches newer than the whole ones', async () => {
    await database.query(BEFORE)
    const ada = await human('Ada'), bob = await human('Bob')
    const room = await groupWith(ada, [bob]), pinned = await groupWith(ada, [bob])
    await database.query('UPDATE chat.chat_members SET is_pinned=true WHERE chat_id=$1 AND user_id=$2', [pinned, ada])
    for (const text of ['the deploy is done', 'release notes v1.2', '回滚测试完成', '42 items', 'deploy-ready'])
      await say(room, bob, text)
    await say(room, bob, attachment('deploy.png', 'image/png', 'image') + '\n[Caption]\nrelease notes')
    for (let i = 0; i < 30; i++) await say(i % 3 ? room : pinned, bob, ['redeployed ' + i, 'releasenotes ' + i, '这是测试abc' + i, 'item42 ' + i][i % 4])
    await say(pinned, bob, 'redeployed for you', { to: [ada] })
    await say(room, bob, 'release  notes, again', { to: [ada] })
    const every = async (query: string, limit: number) => (await database.query(`SELECT m.id FROM chat.message_search_docs d
        JOIN chat.messages m ON m.id = d.message_id JOIN chat.chats c ON c.id = m.chat_id
        JOIN chat.chat_members a ON a.chat_id = c.id AND a.user_id = $2
       WHERE c.id = ANY ($3) AND d.body OPERATOR(extensions.&@~) $1
       ORDER BY 2 * pg_temp.search_hit_level_before(chat_private.search_rank_text(d.body), $1)
              + 1.5 * power(0.5::float8, LEAST(1022, GREATEST(0, extract(epoch FROM statement_timestamp() - m.created_at)::float8) / 1209600))
              + CASE WHEN chat_private.calls_reader(m.id, m.sender_user_id, $2) THEN 1 ELSE 0 END
              + CASE WHEN c.kind = 'dm' OR a.is_pinned THEN 0.5 ELSE 0 END DESC, m.created_at DESC, m.seq DESC, m.id
       LIMIT $4`, [query, ada, [room, pinned], limit])).rows.map((r) => r.id)
    for (const [query, limit] of [['deploy', 1], ['deploy', 3], ['deploy', 10], ['release notes', 2], ['release notes', 6], ['测试', 3],
      ['42', 2], ['42', 8]] as const) {
      expect([query, limit, ids(await search(ada, null, { p_query: query, p_kinds: ['relevance'], p_limit: limit }))])
        .toEqual([query, limit, await every(query, limit)])
    }
  })

  it('keeps every hit tied at the cut: same-age mentions in a pinned room, on every page size', async () => {
    // Each age gives a recency term that is not exact in binary. All hits of a case tie on level, age, mention and pin.
    // The first pass samples 4 * limit hits for an ASCII query, so with 100 hits every page size below leaves tied hits
    // to the second pass, which must keep them against the cut.
    for (const age of ['17 seconds', '3 minutes', '41 minutes', '5 hours', '1 day 3 hours', '2 days 7 minutes', '9 days 11 hours', '13 days']) {
      const ada = await human('Ada'), bob = await human('Bob')
      const pinned = await groupWith(ada, [bob])
      await database.query('UPDATE chat.chat_members SET is_pinned=true WHERE chat_id=$1 AND user_id=$2', [pinned, ada])
      await database.query(`INSERT INTO chat.messages (id, chat_id, sender_user_id, content, content_type, created_at, to_user_ids)
        SELECT gen_random_uuid(), $1, $2, 'redeployed ' || i, 'text', statement_timestamp() - $3::interval, ARRAY[$4]
          FROM generate_series(1, 100) i`, [pinned, bob, age, ada])
      const every = async (limit: number) => (await database.query(`SELECT m.id FROM chat.message_search_docs d
          JOIN chat.messages m ON m.id = d.message_id JOIN chat.chats c ON c.id = m.chat_id
          JOIN chat.chat_members a ON a.chat_id = c.id AND a.user_id = $2
         WHERE c.id = $3 AND d.body OPERATOR(extensions.&@~) $1
         ORDER BY 2 * chat_private.search_hit_level(chat_private.search_rank_text(d.body), $1)
                + 1.5 * power(0.5::float8, LEAST(1022, GREATEST(0, extract(epoch FROM statement_timestamp() - m.created_at)::float8) / 1209600))
                + CASE WHEN chat_private.calls_reader(m.id, m.sender_user_id, $2) THEN 1 ELSE 0 END
                + CASE WHEN c.kind = 'dm' OR a.is_pinned THEN 0.5 ELSE 0 END DESC, m.created_at DESC, m.seq DESC, m.id
         LIMIT $4`, ['deploy', ada, pinned, limit])).rows.map((r) => r.id)
      const hits = await every(1000)
      expect(hits).toHaveLength(100)
      for (const limit of [1, 2, 3, 5, 8]) {
        expect(hits.length).toBeGreaterThan(4 * limit)
        expect([age, limit, ids(await search(ada, null, { p_query: 'deploy', p_kinds: ['relevance'], p_limit: limit }))])
          .toEqual([age, limit, await every(limit)])
      }
    }
  })
})
