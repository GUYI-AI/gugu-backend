import pg from 'pg'
import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from 'vitest'
import { rewindLaterReleases } from '../../support/opsRollback'

/**
 * device-lease-sweep and device-presence-fanout against a release or rollback, which holds the install lock
 * (gugu:foundation-install:v1) while it changes tables.
 *
 * 20261220060000: the jobs take the install lock, shared, before any table, so a release that locks tables in its own
 * order (identity.device_lease_sweeps before identity.gugu_devices) cannot deadlock
 * with them (40P01 in integration, groupRulesNotice1992).
 * 20261220180000: they only try it, and skip the run when it is not free. Waiting for it was still a cycle: the
 * installer holds the lock as a session lock while CREATE INDEX CONCURRENTLY waits for every older open transaction,
 * the waiting job's among them (40P01, the CIC or the job cancelled).
 * Runs in the serial group (it rewinds).
 */
const installLock = "SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('gugu:foundation-install:v1', 0))"
const url = () => {
  const parsed = new URL(process.env.GUGU_INTEGRATION_DATABASE_URL ?? '')
  if (!['localhost', '127.0.0.1', '[::1]'].includes(parsed.hostname)) throw Error('cronJobsAfterInstallLock requires disposable loopback PostgreSQL')
  return parsed.href
}
let db: pg.Client, release: pg.Client, job: pg.Client, jobPid: number
const connect = async () => { const c = new pg.Client({ connectionString: url() }); await c.connect(); await c.query("SET statement_timeout='30s'"); return c }
beforeAll(async () => {
  [db, release, job] = await Promise.all([connect(), connect(), connect()])
  jobPid = (await job.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0]!.pid
})
afterAll(async () => { await Promise.all([db, release, job].map(c => c?.end())) })
beforeEach(async () => { await db.query('BEGIN') })
afterEach(async () => {
  await db.query('ROLLBACK'); await release.query('ROLLBACK'); await job.query('ROLLBACK')
  await release.query("SELECT pg_catalog.pg_advisory_unlock_all()")
})

/** Tables of identity and chat the job's open transaction holds a lock on. */
const tablesHeld = async () => (await db.query<{ relation: string }>(
  `SELECT relation::regclass::text AS relation FROM pg_locks WHERE pid=$1 AND locktype='relation'
     AND relation::regclass::text ~ '^(identity|chat)\\.' ORDER BY 1`, [jobPid])).rows.map(row => row.relation)

/** Runs a job call in an open transaction on the job connection; it must return without waiting. */
async function runHeld(sql: string) {
  await job.query('BEGIN')
  const started = Date.now()
  const result = await job.query(sql)
  expect(Date.now() - started, 'the job waited').toBeLessThan(1000)
  return result.rows
}

it('a sweep during a release skips its run, holding no table, so the release takes its tables in its own order', async () => {
  await release.query('BEGIN')
  await release.query(installLock)
  await release.query('LOCK TABLE identity.device_lease_sweeps IN ACCESS EXCLUSIVE MODE')
  expect(await runHeld('SELECT identity.sweep_device_leases() AS flipped')).toEqual([{ flipped: 0 }])
  expect(await tablesHeld()).toEqual([])
  // The second table of the release's order: before 20261220060000 the sweep held it and this was the deadlock.
  await release.query('LOCK TABLE identity.gugu_devices IN ACCESS EXCLUSIVE MODE')
  await release.query('ROLLBACK'); await job.query('ROLLBACK')
  // Positive control: with the lock free the same call works on the device table.
  await job.query('BEGIN')
  await job.query('SELECT identity.sweep_device_leases()')
  expect(await tablesHeld()).toContain('identity.gugu_devices')
})

it('a presence drain during a release stops before its queue, holding no table', async () => {
  await release.query('BEGIN')
  await release.query(installLock)
  await release.query('LOCK TABLE chat.chat_members IN ACCESS EXCLUSIVE MODE')
  await runHeld('CALL identity.drain_device_presence(1, 50)')
  expect(await tablesHeld()).toEqual([])
  // The drain's first table, which a name-ordered rollback takes after chat.chat_members.
  await release.query('LOCK TABLE identity.pending_device_presence IN ACCESS EXCLUSIVE MODE')
})

it('a job skips while a release waits for the install lock, so the release is not starved', async () => {
  // Another job's transaction holds the lock shared; the release queues for it exclusively.
  await db.query("SELECT pg_catalog.pg_advisory_xact_lock_shared(pg_catalog.hashtextextended('gugu:foundation-install:v1', 0))")
  await release.query('BEGIN')
  const releasing = release.query(installLock)
  const deadline = Date.now() + 5000
  while (!(await db.query("SELECT 1 FROM pg_locks WHERE locktype='advisory' AND mode='ExclusiveLock' AND NOT granted")).rows.length) {
    if (Date.now() > deadline) throw new Error('The release never queued for the install lock')
    await new Promise(resolve => setTimeout(resolve, 20))
  }
  expect(await runHeld('SELECT identity.sweep_device_leases() AS flipped')).toEqual([{ flipped: 0 }])
  expect(await tablesHeld()).toEqual([])
  await db.query('ROLLBACK'); await db.query('BEGIN')
  await expect(releasing).resolves.toBeDefined()
})

it('an install that builds an index concurrently under its session lock finishes while both jobs fire', async () => {
  // The installer's shape: the install lock as a session lock, then CREATE INDEX CONCURRENTLY outside a transaction.
  // Before 20261220180000 a job waiting on that lock was an open transaction the CIC waited for: 40P01.
  await release.query("SELECT pg_catalog.pg_advisory_lock(pg_catalog.hashtextextended('gugu:foundation-install:v1', 0))")
  let firing = true
  const jobErrors: string[] = []
  const fire = (async () => {
    while (firing) {
      for (const sql of ['SELECT identity.sweep_device_leases()', 'CALL identity.drain_device_presence(1, 50)']) {
        await job.query(sql).catch(error => { jobErrors.push(`${error.code} ${error.message}`) })
      }
    }
  })()
  try {
    await new Promise(resolve => setTimeout(resolve, 300))
    await release.query('CREATE INDEX CONCURRENTLY cron_jobs_install_probe_idx ON identity.device_lease_sweeps (last_run_at)')
  } finally {
    firing = false; await fire
    await release.query('DROP INDEX IF EXISTS identity.cron_jobs_install_probe_idx')
    await release.query("SELECT pg_catalog.pg_advisory_unlock(pg_catalog.hashtextextended('gugu:foundation-install:v1', 0))")
  }
  expect(jobErrors).toEqual([])
})

const body = async () => (await db.query<{ sweep: string, drain: string }>(
  `SELECT pg_catalog.pg_get_functiondef('identity.sweep_device_leases(integer)'::regprocedure) AS sweep,
          pg_catalog.pg_get_functiondef('identity.drain_device_presence(integer,integer)'::regprocedure) AS drain`)).rows[0]!
const lockKind = async () => {
  const { sweep, drain } = await body()
  const kind = (text: string) => text.includes('pg_try_advisory_xact_lock_shared') ? 'try'
    : text.includes('pg_advisory_xact_lock_shared') ? 'wait' : 'none'
  return { sweep: kind(sweep), drain: kind(drain) }
}

it('the 20261220180000 rollback brings back the waiting bodies and removes the release', async () => {
  expect(await lockKind()).toEqual({ sweep: 'try', drain: 'try' })
  await rewindLaterReleases(db, { through: 'rollback-cron-jobs-skip-during-install.sql' })
  expect(await lockKind()).toEqual({ sweep: 'wait', drain: 'wait' })
  expect((await db.query("SELECT 1 FROM gugu_install.releases WHERE version='20261220180000_cron_jobs_skip_during_install'")).rows).toEqual([])
})

it('the 20261220060000 rollback restores both bodies without the lock and removes the release', async () => {
  await rewindLaterReleases(db, { through: 'rollback-cron-jobs-after-install-lock.sql' })
  expect(await lockKind()).toEqual({ sweep: 'none', drain: 'none' })
  expect((await db.query("SELECT 1 FROM gugu_install.releases WHERE version='20261220060000_cron_jobs_after_install_lock'")).rows).toEqual([])
})

it('both rollbacks refuse with a later release installed', async () => {
  await db.query("INSERT INTO gugu_install.releases(version,digest) VALUES ('29991231000000_later','x')")
  await db.query('SAVEPOINT refusal')
  await expect(rewindLaterReleases(db, { refuse: 'rollback-cron-jobs-skip-during-install.sql' })).rejects.toThrow(/requires its release and no later release/)
  await db.query('ROLLBACK TO SAVEPOINT refusal')
  await expect(rewindLaterReleases(db, { refuse: 'rollback-cron-jobs-after-install-lock.sql' })).rejects.toThrow(/requires its release and no later release/)
})
