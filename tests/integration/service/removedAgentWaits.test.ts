// 20261226180700_removed_agent_waits: an agent removed, from the server or from a conversation, takes no message there, so
// no message is left waiting on it.
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { installReleases } from '../../../scripts/foundation.mjs'
import { waitsWorld } from '../../support/agentWaits'
import { rewindLaterReleases } from '../../support/opsRollback'

const url = new URL(process.env.GUGU_INTEGRATION_DATABASE_URL ?? '')
const RELEASE = '20261226180700_removed_agent_waits'
let db: pg.Client
const open = async () => { const client = new pg.Client({ connectionString: url.href }); await client.connect(); return client }

beforeAll(async () => {
  if (!['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) throw Error('removedAgentWaits requires disposable loopback PostgreSQL')
  db = await open()
})
afterAll(async () => { await db?.end() })

type World = Awaited<ReturnType<typeof waitsWorld>>
type Statement = readonly [sql: string, values: unknown[]]
const archive = (w: World, identity = true): Statement => ['SELECT identity.archive_user($1,$2)', [w.agent, identity]]
/** Removes a member of the group, or leaves it, as `by`. */
const unseat = (w: World, member = w.agent, by = w.owner): Statement => ['SELECT chat.remove_group_member_as($1,$2,$3)', [w.group, member, by]]
const run = (w: World, [sql, values]: Statement, as = w.owner) => w.run(as, sql, values)
/** What a host writes when its instance does not have the agent. */
const report = (messageId: string, agent: string): Statement => [`UPDATE identity.gugu_device_commands
  SET status='error', result='{"reason":"undelivered"}' WHERE type='agent.deliver' AND payload->>'message_id'=$1 AND payload->>'agent_user_id'=$2`,
[messageId, agent]]
/** The peer's agent, waiting too: nothing done to the owner's agent touches it. */
async function peerWait(w: World) {
  const id = await w.send({ to: w.peerAgent })
  await run(w, report(id, w.peerAgent), w.peer)
  return id
}
/** A topic of the group with the owner in it. */
async function topicOf(w: World) {
  const topic = randomUUID(), source = await w.send({ to: w.owner })
  await db.query(`INSERT INTO chat.chats(id,kind,name,creator_user_id,source_chat_id,source_message_id) VALUES ($1,'topic','waits',$2,$3,$4)`,
    [topic, w.owner, w.group, source])
  await db.query("INSERT INTO chat.chat_members(chat_id,user_id,role) VALUES ($1,$2,'owner')", [topic, w.owner])
  return topic
}
const seatAgain = (w: World) => db.query("INSERT INTO chat.chat_members(chat_id,user_id,role) VALUES ($1,$2,'member')", [w.group, w.agent])

/** Inside one transaction that is rolled back. */
async function rolledBack(body: () => Promise<void>) {
  await db.query('BEGIN')
  try { await body() } finally { await db.query('ROLLBACK') }
}

/** Committed, for connections that interleave; erased afterwards. */
async function committed(body: (w: World, id: string) => Promise<void>) {
  await db.query('BEGIN')
  const w = await waitsWorld(db)
  const id = await w.send()
  await db.query('COMMIT')
  try { await body(w, id) } finally {
    await db.query('ROLLBACK')
    const people = [w.owner, w.peer, w.outsider]
    await db.query('DELETE FROM chat.chats WHERE id=ANY($1::text[])', [[w.group, w.otherGroup]])
    await db.query('DELETE FROM identity.users WHERE owner_user_id=ANY($1::text[])', [people])
    await db.query('DELETE FROM identity.gugu_devices WHERE user_id=ANY($1::uuid[])', [people])
    await db.query('DELETE FROM auth.users WHERE id=ANY($1::uuid[])', [people])
  }
}

/** A transaction on its own connection, signed in as `user`, or as the installing role. */
async function transaction(user?: string) {
  const client = await open()
  await client.query('BEGIN')
  if (user) {
    await client.query("SELECT set_config('request.jwt.claims',$1,true)", [JSON.stringify({ sub: user, role: 'authenticated' })])
    await client.query('SET LOCAL ROLE authenticated')
  }
  return client
}

/** Starts `work` and returns once it is through or waits for a lock. */
async function started(client: pg.Client, work: () => Promise<unknown>) {
  let done = false
  const result = work().then(() => undefined, (error: Error & { code?: string }) => error).finally(() => { done = true })
  const { processID } = client as unknown as { processID: number }
  await expect.poll(async () => done
    || (await db.query('SELECT wait_event_type FROM pg_stat_activity WHERE pid=$1', [processID])).rows[0]?.wait_event_type === 'Lock', { timeout: 10_000 }).toBe(true)
  return { result, waiting: !done }
}

describe('a removed agent', () => {
  it('leaves no message waiting on it, and none starts to', () => rolledBack(async () => {
    const w = await waitsWorld(db)
    const waiting = await w.send(), later = await w.send(), peers = await peerWait(w)
    await w.settle(waiting)
    // Archiving the session alone keeps the identity, which can be restored and take the message.
    await run(w, archive(w, false))
    expect(await w.waits()).toHaveLength(2)

    await run(w, archive(w))
    expect(await w.waits()).toEqual([[peers, w.peerAgent]])
    expect((await w.row(waiting)).waiting_agents).toEqual([])
    // Its host settles a command sent before the removal.
    await w.settle(later)
    expect(await w.waits()).toEqual([[peers, w.peerAgent]])
  }))

  it('leaves none waiting in a conversation it is removed from, and none starts to there', () => rolledBack(async () => {
    const w = await waitsWorld(db)
    const topic = await topicOf(w)
    const waiting = await w.send(), later = await w.send(), inTopic = await w.send({ chat: topic }), elsewhere = await w.send({ chat: w.otherGroup })
    const peers = await peerWait(w)
    for (const id of [waiting, inTopic, elsewhere]) await w.settle(id)
    expect(await w.waits()).toHaveLength(4)

    await run(w, unseat(w))
    expect(await w.waits()).toEqual([[elsewhere, w.agent], [peers, w.peerAgent]].sort())
    expect((await w.row(waiting)).waiting_agents).toEqual([])
    await w.settle(later)
    expect(await w.waits()).toHaveLength(2)
    // A person leaving takes their agents out with them.
    await run(w, unseat(w, w.peer, w.peer), w.peer)
    expect(await w.waits()).toEqual([[elsewhere, w.agent]])
  }))

  it('is not waited for on a message from before it was added back', () => rolledBack(async () => {
    const w = await waitsWorld(db)
    const before = await w.send()
    await run(w, unseat(w))
    await seatAgain(w)
    // Its inbox starts after the seat, so it never sees that message.
    await w.settle(before)
    expect(await w.waits()).toEqual([])
    const after = await w.send()
    await w.settle(after)
    expect(await w.waits()).toEqual([[after, w.agent]])
  }))

  it('is waited for on the message that brings it into a topic', () => rolledBack(async () => {
    const w = await waitsWorld(db)
    const topic = await topicOf(w)
    const first = await w.send({ chat: topic })
    await w.settle(first)
    expect(await w.waits()).toEqual([[first, w.agent]])
  }))
})

describe('a report and a removal at once', () => {
  const removals = [['its identity', archive], ['its seat', (w: World) => unseat(w)]] as const

  it.each(removals)('the removal of %s waits for a report already under way, and takes its row', (_, removing) => committed(async (w, id) => {
    const host = await transaction(w.owner), removal = await transaction(w.owner)
    try {
      await host.query(...spread(report(id, w.agent)))
      const removed = await started(removal, () => removal.query(...spread(removing(w))))
      await host.query('COMMIT')
      expect(await removed.result).toBeUndefined()
      await removal.query('COMMIT')
      expect(await w.waits()).toEqual([])
    } finally { await host.end(); await removal.end() }
  }))

  it.each(removals)('a report waits for the removal of %s under way, and records nothing', (_, removing) => committed(async (w, id) => {
    const removal = await transaction(w.owner), host = await transaction(w.owner)
    try {
      await removal.query(...spread(removing(w)))
      const reported = await started(host, async () => { await host.query(...spread(report(id, w.agent))); await host.query('COMMIT') })
      await removal.query('COMMIT')
      expect(await reported.result).toBeUndefined()
      expect(await w.waits()).toEqual([])
    } finally { await host.end(); await removal.end() }
  }))

  // Removing a computer and deleting an account hold the agent's identity and seats when they reach its commands. A report
  // holds its command when it records, so recording must take none of those.
  it.each([
    ['removing its computer', true, (w: World): Statement => ['SELECT identity.remove_device($1,true)', [`waits-${w.agent}`]]],
    ['deleting its owner\'s account', false, (w: World): Statement => ['DELETE FROM auth.users WHERE id=$1::uuid', [w.owner]]],
  ] as const)('%s does not deadlock with a report', (_, signedIn, removing) => committed(async (w, id) => {
    const host = await transaction(w.owner), removal = await transaction(signedIn ? w.owner : undefined)
    try {
      // What the report's UPDATE takes before its trigger runs.
      await host.query("SELECT 1 FROM identity.gugu_device_commands WHERE type='agent.deliver' AND payload->>'message_id'=$1 FOR NO KEY UPDATE", [id])
      const removed = await started(removal, () => removal.query(...spread(removing(w))))
      expect(removed.waiting).toBe(true)
      const reported = await started(host, async () => { await host.query(...spread(report(id, w.agent))); await host.query('COMMIT') })
      expect(await reported.result).toBeUndefined()
      expect(await removed.result).toBeUndefined()
      await removal.query('COMMIT')
      expect(await w.waits()).toEqual([])
    } finally { await host.end(); await removal.end() }
  }))
})

/** pg's query takes the statement and its values as two arguments. */
function spread([sql, values]: Statement): [string, unknown[]] { return [sql, values] }

describe('installing the release', () => {
  const definitions = async () => (await db.query(`SELECT pg_get_functiondef('identity.archive_user(text,boolean)'::regprocedure) AS archive,
    pg_get_functiondef('chat.publish_member_change()'::regprocedure) AS member,
    pg_get_functiondef('chat_private.record_agent_wait(text,text,text)'::regprocedure) AS record,
    to_regprocedure('chat_private.drop_agent_waits(text,text)')::text AS drop,
    has_function_privilege('authenticated','identity.archive_user(text,boolean)','EXECUTE') AS callable,
    has_function_privilege('anon','identity.archive_user(text,boolean)','EXECUTE') AS anonymous`)).rows[0]

  it('drops the waits left from before, and only those; rolling back restores what it changed', () => rolledBack(async () => {
    // As this release left them: later releases edit these functions too, and only this one is replayed below.
    await rewindLaterReleases(db, RELEASE)
    const installed = await definitions()
    expect([installed.callable, installed.anonymous]).toEqual([true, false])
    await rewindLaterReleases(db, { through: 'rollback-removed-agent-waits.sql' })
    const before = await definitions()
    expect(before.archive).not.toContain('drop_agent_waits')
    expect(before.member).not.toContain('drop_agent_waits')
    expect(before.member).toContain('x.seq <= m.last_read_seq')
    expect(before.record).not.toContain('removed_at')
    expect(before.drop).toBeNull()
    expect([before.callable, before.anonymous]).toEqual([true, false])

    const w = await waitsWorld(db)
    const topic = await topicOf(w)
    const entering = await w.send({ chat: topic }), waiting = await w.send(), left = await w.send({ chat: w.otherGroup })
    const rejoined = await w.send(), peers = await peerWait(w)
    for (const id of [entering, waiting, left]) await w.settle(id)
    await run(w, ['SELECT chat.remove_group_member_as($1,$2,$3)', [w.otherGroup, w.agent, w.owner]])
    await run(w, unseat(w, w.peer, w.peer), w.peer)
    await run(w, unseat(w))
    await seatAgain(w)
    await w.settle(rejoined)
    // What the release is for: without it all of these stay waited for, the last one by an agent that cannot see it.
    expect((await w.waits()).map(([id]) => id).sort()).toEqual([entering, waiting, left, rejoined, peers].sort())
    await db.query(readFileSync(new URL(`../../../supabase/migrations/${RELEASE}.sql`, import.meta.url), 'utf8'))
    // None has a seat that shows the message: the topic's seat went with the group's.
    expect(await w.waits()).toEqual([])
    expect((await w.row(left)).waiting_agents).toEqual([])
    expect(await definitions()).toEqual(installed)
  }))

  it('keeps the waits of agents that still take the message', () => rolledBack(async () => {
    await rewindLaterReleases(db, { through: 'rollback-removed-agent-waits.sql' })
    const w = await waitsWorld(db)
    const topic = await topicOf(w)
    const entering = await w.send({ chat: topic }), waiting = await w.send(), peers = await peerWait(w)
    for (const id of [entering, waiting]) await w.settle(id)
    await db.query(readFileSync(new URL(`../../../supabase/migrations/${RELEASE}.sql`, import.meta.url), 'utf8'))
    expect(await w.waits()).toEqual([[entering, w.agent], [waiting, w.agent], [peers, w.peerAgent]].sort())
  }))

  it.each([['its identity', archive], ['its seat', (w: World) => unseat(w)]] as const)(
    'waits for a removal of %s that the functions from before are still making', async (_, removing) => {
      const client = await open()
      const query = async (sql: string) => { const result = await client.query(sql); return (Array.isArray(result) ? result.at(-1)! : result).rows }
      await rewindLaterReleases(db, { through: 'rollback-removed-agent-waits.sql', execution: 'standalone' })
      try {
        await committed(async (w, id) => {
          await db.query('BEGIN'); await w.settle(id); await db.query('COMMIT')
          const removal = await transaction(w.owner)
          try {
            await removal.query(...spread(removing(w)))
            const installed = await started(client, () => installReleases(query))
            await removal.query('COMMIT')
            expect(await installed.result).toBeUndefined()
            expect(await w.waits()).toEqual([])
          } finally { await removal.end() }
        })
      } finally {
        await client.query('ROLLBACK')
        await installReleases(query)
        await client.end()
      }
    })
})
