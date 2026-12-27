// 20261226179300_client_version: the client version a server says it supports. Every case rolls back.
import pg from 'pg'
import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from 'vitest'
import { rewindLaterReleases } from '../../support/opsRollback'
import { declareClientVersion } from '../../../scripts/setup-files.mjs'
import { releases } from '../../../scripts/foundation.mjs'

let db: pg.Client
beforeAll(async () => {
  const url = new URL(process.env.GUGU_INTEGRATION_DATABASE_URL ?? '')
  if (!['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) throw Error('clientVersion requires disposable loopback PostgreSQL')
  db = new pg.Client({ connectionString: url.href }); await db.connect()
})
afterAll(async () => { await db?.end() })
beforeEach(async () => { await db.query('BEGIN') })
afterEach(async () => { await db.query('ROLLBACK') })

/** What a client is told, signed in or not. */
async function told() {
  const answers = []
  for (const role of ['anon', 'authenticated']) {
    await db.query('SET LOCAL ROLE ' + role)
    answers.push((await db.query('SELECT public.capabilities() AS answer')).rows[0].answer)
    await db.query('RESET ROLE')
  }
  expect(answers[0]).toEqual(answers[1])
  return answers[0]
}

it('names no version until setup declares one, then the latest declared, and none again when taken back', async () => {
  expect((await told()).max_client_version).toBeNull()
  await declareClientVersion(db, '0.3.33')
  expect((await told()).max_client_version).toBe('0.3.33')
  await declareClientVersion(db, '0.4.0')
  expect((await told()).max_client_version).toBe('0.4.0')
  await declareClientVersion(db, undefined)
  expect((await told()).max_client_version).toBeNull()
})

it('lets no client role read or write the declaration', async () => {
  for (const role of ['anon', 'authenticated', 'service_role']) {
    expect((await db.query(`SELECT has_table_privilege($1, 'gugu_install.client_version', 'SELECT,INSERT,UPDATE,DELETE') AS may`, [role])).rows)
      .toEqual([{ may: false }])
  }
})

it('rolls back to the answer of the release before it, and installs again', async () => {
  await db.query("INSERT INTO gugu_install.capabilities(name) VALUES ('collab_files')")
  const { max_client_version: _, ...before } = await told()
  await rewindLaterReleases(db, { through: 'rollback-client-version.sql' })
  const at = releases.findIndex(entry => entry.version === '20261226179300_client_version')
  const previous = { ...before, release: releases[at - 1]!.version.slice(0, 14) }
  expect(await told()).toEqual(previous)
  // The release's own SQL; the installer records the release itself.
  await db.query(releases[at]!.sql)
  expect(await told()).toEqual({ ...previous, max_client_version: null })
})
