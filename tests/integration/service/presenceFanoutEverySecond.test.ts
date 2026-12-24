import pg from 'pg'
import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from 'vitest'

/**
 * 20261215210000: device-presence-fanout drains every second instead of every 5 seconds. Each test runs in a
 * transaction that is rolled back; this file runs in the serial group (the rollback reschedules the job).
 */
let db: pg.Client
beforeAll(async () => {
  const url = new URL(process.env.GUGU_INTEGRATION_DATABASE_URL ?? '')
  if (!['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) throw Error('presenceFanoutEverySecond requires disposable loopback PostgreSQL')
  db = new pg.Client({ connectionString: url.href }); await db.connect()
})
beforeEach(async () => { await db.query('BEGIN'); await db.query("SET LOCAL statement_timeout='20s'") })
afterEach(async () => { await db.query('ROLLBACK') })
afterAll(async () => { await db?.end() })

const drain = 'CALL identity.drain_device_presence(4, 50)'
const job = async () => (await db.query("SELECT schedule, command, active FROM cron.job WHERE jobname='device-presence-fanout'")).rows

it('runs the same drain every second', async () => {
  expect(await job()).toEqual([{ schedule: '1 seconds', command: drain, active: true }])
})
