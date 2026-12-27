// 20261226180700_removed_agent_waits: a removed agent takes no message, so no message is left waiting on it.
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

  it('has none recorded by a host that reports while the removal is committing', async () => {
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
      await removal.query('SELECT identity.archive_user($1,true)', [w.agent])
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

  it('loses, when the release installs, the waits left from before; rolling back restores the two functions', async () => {
    const definitions = async () => (await db.query(`SELECT pg_get_functiondef('identity.archive_user(text,boolean)'::regprocedure) AS archive,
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
      expect([before.callable, before.anonymous]).toEqual([true, false])

      const w = await waitsWorld(db)
      const waiting = await w.send(), peers = await peerWait(w)
      await w.settle(waiting)
      await remove(w)
      // What the release is for: without it the removed agent stays waited for.
      expect((await w.row(waiting)).waiting_agents).toEqual([w.agent])
      await db.query(readFileSync(new URL('../../../supabase/migrations/20261226180700_removed_agent_waits.sql', import.meta.url), 'utf8'))
      expect((await w.row(waiting)).waiting_agents).toEqual([])
      expect(await w.waits()).toEqual([[peers, w.peerAgent]])
      expect(await definitions()).toEqual(installed)
    } finally { await db.query('ROLLBACK') }
  })
})
