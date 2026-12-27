import { readFileSync } from 'node:fs'
import pg from 'pg'
import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from 'vitest'
import { waitsWorld } from '../../support/agentWaits'
import { rewindLaterReleases } from '../../support/opsRollback'

/**
 * 20261226178100_agent_waits: what it does is tested in agentWaits.test.ts. Here its rollback, and what installing it
 * records for the commands already settled. It rewinds releases, so it runs alone.
 */
let db: pg.Client
beforeAll(async () => {
  const url = new URL(process.env.GUGU_INTEGRATION_DATABASE_URL ?? '')
  if (!['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) throw Error('agentWaitsRollback requires disposable loopback PostgreSQL')
  db = new pg.Client({ connectionString: url.href }); await db.connect()
})
afterAll(async () => { await db?.end() })
beforeEach(async () => { await db.query('BEGIN') })
afterEach(async () => { await db.query('ROLLBACK') })

const state = async () => (await db.query(`SELECT
  pg_get_functiondef('chat.message_row(text)'::regprocedure) LIKE '%waiting_agents%' AS "inRow",
  pg_get_functiondef('chat.publish_member_change()'::regprocedure) LIKE '%message_agent_waits%' AS "inRead",
  to_regclass('chat.message_agent_waits') IS NOT NULL AS "table",
  (SELECT count(*)::int FROM pg_trigger WHERE tgname IN ('agent_deliver_records_wait','message_deliveries_clear_agent_wait','messages_clear_agent_waits')) AS triggers,
  (SELECT count(*)::int FROM pg_proc WHERE proname IN ('record_agent_wait','record_wait_of_undelivered_command','clear_agent_wait_on_receipt','clear_agent_waits_on_notice','clear_agent_waits')) AS functions`)).rows[0]

it('rolls back to the row as it was; installing records the messages still waiting', async () => {
  expect(await state()).toEqual({ inRow: true, inRead: true, table: true, triggers: 3, functions: 5 })
  await rewindLaterReleases(db, { through: 'rollback-agent-waits.sql' })
  expect(await state()).toEqual({ inRow: false, inRead: false, table: false, triggers: 0, functions: 0 })
  // Both scripts wait 10 ms inside their locking block; what follows them in the same transaction must not.
  const lockTimeout = async () => (await db.query('SHOW lock_timeout')).rows[0].lock_timeout
  expect(await lockTimeout()).toBe('5s')

  const w = await waitsWorld(db)
  const waiting = await w.send(), read = await w.send(), held = await w.send({ chat: w.otherGroup })
  for (const id of [waiting, read, held]) await w.settle(id)
  await w.read(read)
  await db.query('RESET ROLE')
  // Posted after the command: its host has held the agent since. `created_at` is the transaction's time, so date the command back.
  await db.query(`UPDATE identity.gugu_device_commands SET completed_at = now() - interval '1 minute' WHERE payload->>'message_id'=$1`, [held])
  await w.notice(held, 'notAdmitted')
  await db.query(readFileSync(new URL('../../../supabase/migrations/20261226178100_agent_waits.sql', import.meta.url), 'utf8'))
  expect(await lockTimeout()).toBe('5s')
  expect(await w.waits()).toEqual([[waiting, w.agent]])
})
