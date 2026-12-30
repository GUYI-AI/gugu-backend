import pg from 'pg'
import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from 'vitest'

/**
 * 20261226189000: the cron history prune walks run ids from the oldest and stops at the first run started
 * inside the retention window, instead of reading the whole table.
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

/** Ages are in days; `ended: null` is a run that never finished. */
const run = (runid: number, started: number, ended: number | null) => db.query(
  `INSERT INTO cron.job_run_details (jobid, runid, status, start_time, end_time)
   VALUES (0, $1, 'succeeded', now() - make_interval(days => $2::int), now() - make_interval(days => $3::int))`,
  [runid, started, ended])
const prune = async (limit: number) => (await db.query('SELECT identity.prune_cron_run_details($1) AS n', [limit])).rows[0].n
const left = async () => (await db.query('SELECT runid::int FROM cron.job_run_details WHERE runid < 0 ORDER BY runid')).rows.map(r => r.runid)
/** Ahead of the expired runs: one still unfinished and one that finished recently. Neither counts against the limit. */
const history = async () => {
  await run(-10, 30, null); await run(-9, 30, 1); await run(-8, 30, 30); await run(-7, 29, 29)
  await run(-6, 9, 8); await run(-5, 1, 1)
}

it('deletes one expired run behind kept ones when the limit is 1', async () => {
  await history()
  for (const expected of [[-10, -9, -7, -6, -5], [-10, -9, -6, -5], [-10, -9, -5]]) {
    expect(await prune(1)).toBe(1)
    expect(await left()).toEqual(expected)
  }
})

it('fills the limit with expired runs only', async () => {
  await history()
  expect(await prune(3)).toBe(3)
  expect(await left()).toEqual([-10, -9, -5])
})

it('stops at the first run started inside the retention window', async () => {
  await run(-10, 30, 30); await run(-9, 1, 1); await run(-8, 30, 30)
  expect(await prune(100)).toBe(1)
  expect(await left()).toEqual([-9, -8])
})
