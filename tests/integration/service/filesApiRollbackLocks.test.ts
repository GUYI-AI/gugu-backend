import pg from 'pg'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { rewindLaterReleases } from '../../support/opsRollback'

/**
 * ops/rollback-files-api.sql against a VACUUM of chat.workspace_items (CI saw it with autovacuum: 40P01, "waits for
 * AccessExclusiveLock … blocked by process …: autovacuum: VACUUM ANALYZE chat.workspace_items"). A grant rewrites the
 * table's pg_class row; VACUUM, holding its own lock on the table, waits for that row's transaction before it records
 * its statistics; a CREATE POLICY on the table then waits for VACUUM. The rollback locks every relation it changes before
 * its first change, so a VACUUM started meanwhile waits for the rollback instead, and nothing deadlocks.
 *
 * Order forced here: a writer holds chat_private.closed_direct_seats, the rollback starts and waits behind it, a VACUUM of
 * chat.workspace_items starts, then the writer goes.
 */
const url = process.env.GUGU_INTEGRATION_DATABASE_URL ?? ''
// Newer releases already hold workspace_items and chat_members in the rewind transaction.
// The files rollback locks this table after workspace_items and before its first grant.
const writerLock = 'LOCK TABLE chat_private.closed_direct_seats IN ROW EXCLUSIVE MODE'
// The file runs once, in the test's transaction: no retry on 55P03.
const rollback = { refuse: 'rollback-files-api.sql', execution: 'once' } as const
let db: pg.Client, writer: pg.Client, vacuum: pg.Client

async function waitingOnLock(client: pg.Client) {
  const { processID } = client as unknown as { processID: number }
  const deadline = Date.now() + 4000
  while (Date.now() < deadline) {
    const { rows } = await db.query('SELECT wait_event_type FROM pg_stat_activity WHERE pid = $1', [processID])
    if (rows[0]?.wait_event_type === 'Lock') return
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  throw new Error(`process ${processID} never waited on a lock`)
}

beforeEach(async () => {
  const owned = new URL(url)
  if (!['127.0.0.1', 'localhost', '[::1]'].includes(owned.hostname)) throw Error('Owned loopback database required')
  db = new pg.Client({ connectionString: url })
  writer = new pg.Client({ connectionString: url })
  vacuum = new pg.Client({ connectionString: url })
  await Promise.all([db.connect(), writer.connect(), vacuum.connect()])
})

afterEach(async () => {
  await writer.query('ROLLBACK').catch(() => undefined)
  await db.query('ROLLBACK').catch(() => undefined)
  await Promise.all([db.end(), writer.end(), vacuum.end()])
})

it('a VACUUM of chat.workspace_items started while the rollback waits does not deadlock it', async () => {
  // The rollback's own session runs it in a transaction that is rolled back: the database keeps the release.
  const rollbackSession = new pg.Client({ connectionString: url })
  await rollbackSession.connect()
  try {
    await rollbackSession.query('BEGIN')
    await rewindLaterReleases(rollbackSession, '20261220250000_files_api')

    await writer.query('BEGIN')
    await writer.query(writerLock)

    const rolledBack = rewindLaterReleases(rollbackSession, rollback).then(() => 'done', (error) => error)
    await waitingOnLock(rollbackSession)

    const vacuumed = vacuum.query('VACUUM (ANALYZE) chat.workspace_items').then(() => 'done', (error) => error)
    await waitingOnLock(vacuum)

    await writer.query('ROLLBACK')
    expect(await rolledBack).toBe('done')
    await rollbackSession.query('ROLLBACK')
    expect(await vacuumed).toBe('done')
  } finally {
    await rollbackSession.query('ROLLBACK').catch(() => undefined)
    await rollbackSession.end()
  }
}, 30_000)

it('a writer holding a touched table past the lock timeout refuses the rollback with 55P03 before it changes anything', async () => {
  await db.query('BEGIN')
  await rewindLaterReleases(db, '20261220250000_files_api')
  await writer.query('BEGIN')
  await writer.query(writerLock)
  await expect(rewindLaterReleases(db, rollback)).rejects.toMatchObject({ code: '55P03' })
}, 30_000)
