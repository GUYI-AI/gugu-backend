import pg from 'pg'
import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from 'vitest'
import { rewindLaterReleases } from '../../support/opsRollback'

/**
 * 20261225113000_bot_get_updates_waits: what it does is tested in groupBots.test.ts and botGetUpdatesWaits.test.ts. Here only its
 * rollback, which rewinds releases and so runs alone: chat_private.bot_api_get_updates comes back as the base had it
 * (pg_get_functiondef md5 of a database without the release), and what the release added is gone.
 */
let db: pg.Client
beforeAll(async () => {
  const url = new URL(process.env.GUGU_INTEGRATION_DATABASE_URL ?? '')
  if (!['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) throw Error('botGetUpdatesWaitsRollback requires disposable loopback PostgreSQL')
  db = new pg.Client({ connectionString: url.href }); await db.connect()
})
afterAll(async () => { await db?.end() })
beforeEach(async () => { await db.query('BEGIN') })
afterEach(async () => { await db.query('ROLLBACK') })

const state = async () => (await db.query(`SELECT
  (SELECT md5(pg_get_functiondef(oid)) FROM pg_proc
    WHERE proname='bot_api_get_updates' AND pronamespace='chat_private'::regnamespace) AS body,
  (SELECT count(*)::int FROM pg_trigger WHERE tgname IN ('message_agent_wakes_signal_bot','bot_tokens_signal_bot')) AS triggers,
  (SELECT count(*)::int FROM pg_proc WHERE proname IN ('bot_api_signal','signal_bot_wake','signal_bot_token')) AS functions,
  (SELECT array_agg(attname::text ORDER BY attnum) FROM pg_attribute WHERE attrelid='chat.bot_polls'::regclass AND attnum>0 AND NOT attisdropped) AS columns,
  (SELECT count(*)::int FROM gugu_install.releases WHERE version='20261225113000_bot_get_updates_waits') AS installed`)).rows[0]
const BASE = '90c0b5f680ee0934574c3e7ece54739a'

it('the rollback brings back getUpdates as it was and drops what the release added', async () => {
  const before = await state()
  expect(before).toMatchObject({ triggers: 2, functions: 3, installed: 1 })
  expect(before.body).not.toBe(BASE)
  await rewindLaterReleases(db, { through: 'rollback-bot-get-updates-waits.sql' })
  expect(await state()).toEqual({ body: BASE, triggers: 0, functions: 0, columns: ['agent_user_id', 'polled_at', 'returned'], installed: 0 })
})
