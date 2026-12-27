// 20261226180700_removed_agent_waits: an agent removed, from the server or from a conversation, takes no message there, so
// no message is left waiting on it.
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { waitsWorld } from '../../support/agentWaits'
import { rewindLaterReleases } from '../../support/opsRollback'

const url = new URL(process.env.GUGU_INTEGRATION_DATABASE_URL ?? '')
let db: pg.Client
const open = async () => { const client = new pg.Client({ connectionString: url.href }); await client.connect(); return client }

beforeAll(async () => {
  if (!['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) throw Error('removedAgentWaits requires disposable loopback PostgreSQL')
  db = await open()
})
afterAll(async () => { await db?.end() })

type World = Awaited<ReturnType<typeof waitsWorld>>
const remove = (w: World, identity = true) => w.run(w.owner, 'SELECT identity.archive_user($1,$2)', [w.agent, identity])
/** Removes a member of the group, or leaves it, as `by`. */
const unseat = (w: World, member: string, by = w.owner) => w.run(by, 'SELECT chat.remove_group_member_as($1,$2,$3)', [w.group, member, by])
/** A topic of the group with the owner and their agent in it. */
async function topicOf(w: World) {
  const topic = randomUUID(), source = await w.send({ to: w.owner })
  await db.query(`INSERT INTO chat.chats(id,kind,name,creator_user_id,source_chat_id,source_message_id) VALUES ($1,'topic','waits',$2,$3,$4)`,
    [topic, w.owner, w.group, source])
  await db.query("INSERT INTO chat.chat_members(chat_id,user_id,role) VALUES ($1,$2,'owner'),($1,$3,'member')", [topic, w.owner, w.agent])
  return topic
}
/** The peer's agent, waiting too: removing the owner's agent leaves it alone. */
async function peerWait(w: World) {
  const id = await w.send({ to: w.peerAgent })
  await w.run(w.peer, `UPDATE identity.gugu_device_commands SET status='error', result='{"reason":"undelivered"}'
    WHERE type='agent.deliver' AND payload->>'message_id'=$1 AND payload->>'agent_user_id'=$2`, [id, w.peerAgent])
  return id
}

describe('a removed agent', () => {
  it('leaves no message waiting on it, and none starts to', async () => {
    await db.query('BEGIN')
    try {
      const w = await waitsWorld(db)
      const waiting = await w.send(), later = await w.send(), peers = await peerWait(w)
      await w.settle(waiting)
      // Archiving the session alone keeps the identity, which can be restored and take the message.
      await remove(w, false)
      expect(await w.waits()).toHaveLength(2)

      await remove(w)
      expect(await w.waits()).toEqual([[peers, w.peerAgent]])
      expect((await w.row(waiting)).waiting_agents).toEqual([])
      // Its host settles a command sent before the removal.
      await w.settle(later)
      expect(await w.waits()).toEqual([[peers, w.peerAgent]])
    } finally { await db.query('ROLLBACK') }
  })

  it('leaves none waiting in a conversation it is removed from, and none starts to there', async () => {
    await db.query('BEGIN')
    try {
      const w = await waitsWorld(db)
      const topic = await topicOf(w)
      const waiting = await w.send(), later = await w.send(), inTopic = await w.send({ chat: topic }), elsewhere = await w.send({ chat: w.otherGroup })
      const peers = await peerWait(w)
      for (const id of [waiting, inTopic, elsewhere]) await w.settle(id)
      expect(await w.waits()).toHaveLength(4)

      await unseat(w, w.agent)
      expect(await w.waits()).toEqual([[elsewhere, w.agent], [peers, w.peerAgent]].sort())
      expect((await w.row(waiting)).waiting_agents).toEqual([])
      await w.settle(later)
      expect(await w.waits()).toHaveLength(2)
      // A person leaving takes their agents out with them.
      await unseat(w, w.peer, w.peer)
      expect(await w.waits()).toEqual([[elsewhere, w.agent]])
    } finally { await db.query('ROLLBACK') }
  })

  it.each([
    ['the identity', (w: World) => ['SELECT identity.archive_user($1,true)', [w.agent]] as const],
    ['its seat', (w: World) => ['SELECT chat.remove_group_member_as($1,$2,$3)', [w.group, w.agent, w.owner]] as const],
  ])('has none recorded by a host that reports while a removal of %s is committing', async (_, removing) => {
    await db.query('BEGIN')
    const w = await waitsWorld(db)
    const id = await w.send()
    await db.query('COMMIT')
    const removal = await open(), host = await open()
    const begin = async (client: pg.Client) => {
      await client.query('BEGIN')
      await client.query("SELECT set_config('request.jwt.claims',$1,true)", [JSON.stringify({ sub: w.owner, role: 'authenticated' })])
      await client.query('SET LOCAL ROLE authenticated')
    }
    try {
      await begin(removal)
      const [sql, values] = removing(w)
      await removal.query(sql, [...values])
      await begin(host)
      let done = false
      const settled = host.query(`UPDATE identity.gugu_device_commands SET status='error', result='{"reason":"undelivered"}'
        WHERE type='agent.deliver' AND payload->>'message_id'=$1 AND payload->>'agent_user_id'=$2`, [id, w.agent])
        .then(() => host.query('COMMIT')).then(() => { done = true })
      // The report is either through already or waiting for the removal.
      const { processID } = host as unknown as { processID: number }
      await expect.poll(async () => done
        || (await db.query('SELECT wait_event_type FROM pg_stat_activity WHERE pid=$1', [processID])).rows[0]?.wait_event_type === 'Lock').toBe(true)
      await removal.query('COMMIT')
      await settled
      expect(await w.waits()).toEqual([])
    } finally {
      await removal.end()
      await host.end()
      const people = [w.owner, w.peer, w.outsider]
      await db.query('DELETE FROM chat.chats WHERE id=ANY($1::text[])', [[w.group, w.otherGroup]])
      await db.query('DELETE FROM identity.users WHERE owner_user_id=ANY($1::text[])', [people])
      await db.query('DELETE FROM identity.gugu_devices WHERE user_id=ANY($1::uuid[])', [people])
      await db.query('DELETE FROM auth.users WHERE id=ANY($1::uuid[])', [people])
    }
  })

  it('loses, when the release installs, the waits left from before; rolling back restores the three functions', async () => {
    const definitions = async () => (await db.query(`SELECT pg_get_functiondef('identity.archive_user(text,boolean)'::regprocedure) AS archive,
      pg_get_functiondef('chat.publish_member_change()'::regprocedure) AS member,
      pg_get_functiondef('chat_private.record_agent_wait(text,text,text)'::regprocedure) AS record,
      has_function_privilege('authenticated','identity.archive_user(text,boolean)','EXECUTE') AS callable,
      has_function_privilege('anon','identity.archive_user(text,boolean)','EXECUTE') AS anonymous`)).rows[0]
    await db.query('BEGIN')
    try {
      const installed = await definitions()
      expect([installed.callable, installed.anonymous]).toEqual([true, false])
      await rewindLaterReleases(db, { through: 'rollback-removed-agent-waits.sql' })
      const before = await definitions()
      expect(before.archive).not.toContain('message_agent_waits')
      expect(before.record).not.toContain('removed_at')
      expect(before.member).not.toContain('x.chat_id = m.chat_id;\n')
      expect(before.member).toContain('x.seq <= m.last_read_seq')
      expect([before.callable, before.anonymous]).toEqual([true, false])

      const w = await waitsWorld(db)
      const waiting = await w.send(), left = await w.send({ chat: w.otherGroup }), peers = await peerWait(w)
      await w.settle(waiting)
      await w.settle(left)
      await w.run(w.owner, 'SELECT chat.remove_group_member_as($1,$2,$3)', [w.otherGroup, w.agent, w.owner])
      await remove(w)
      // What the release is for: without it both stay waited for.
      expect((await w.row(waiting)).waiting_agents).toEqual([w.agent])
      expect((await w.row(left)).waiting_agents).toEqual([w.agent])
      await db.query(readFileSync(new URL('../../../supabase/migrations/20261226180700_removed_agent_waits.sql', import.meta.url), 'utf8'))
      expect((await w.row(waiting)).waiting_agents).toEqual([])
      expect((await w.row(left)).waiting_agents).toEqual([])
      expect(await w.waits()).toEqual([[peers, w.peerAgent]])
      expect(await definitions()).toEqual(installed)
    } finally { await db.query('ROLLBACK') }
  })
})
