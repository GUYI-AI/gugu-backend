import pg from 'pg'
import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from 'vitest'

/**
 * 20261226189000: the cron history prune looks only at the oldest finished runs instead of reading the whole table.
 * Each test runs in a transaction that is rolled back. Negative run ids put its rows ahead of the database's own.
 */
let db: pg.Client
beforeAll(async () => {
  const url = new URL(process.env.GUGU_INTEGRATION_DATABASE_URL ?? '')
  if (!['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) throw Error('cronHistoryPrune requires disposable loopback PostgreSQL')
  db = new pg.Client({ connectionString: url.href }); await db.connect()
})
beforeEach(async () => { await db.query('BEGIN'); await db.query("SET LOCAL statement_timeout='20s'") })
afterEach(async () => { await db.query('ROLLBACK') })
afterAll(async () => { await db?.end() })

/** `ageDays: null` is a run that never finished. */
const run = (runid: number, ageDays: number | null) => db.query(
  `INSERT INTO cron.job_run_details (jobid, runid, status, start_time, end_time)
   VALUES (0, $1, 'succeeded', now() - interval '30 days', now() - make_interval(days => $2::int))`, [runid, ageDays])
const prune = async (limit: number) => (await db.query('SELECT identity.prune_cron_run_details($1) AS n', [limit])).rows[0].n
const left = async () => (await db.query('SELECT runid::int FROM cron.job_run_details WHERE runid < 0 ORDER BY runid')).rows.map(r => r.runid)

it('deletes the expired runs among the oldest finished ones and keeps the rest', async () => {
  await run(-10, null); await run(-9, 30); await run(-8, 8); await run(-7, 1); await run(-6, 30)
  // The unfinished run takes no place among the three looked at: -9, -8, -7.
  expect(await prune(3)).toBe(2)
  expect(await left()).toEqual([-10, -7, -6])
  expect(await prune(3)).toBe(1)
  expect(await left()).toEqual([-10, -7])
})
