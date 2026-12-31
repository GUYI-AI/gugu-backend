import { readFileSync } from 'node:fs'
import pg from 'pg'
import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from 'vitest'
import { rewindLaterReleases } from '../../support/opsRollback'

/** 20270101001100_drop_channel_connections: the table goes, and its rollback brings it back empty as it was.
 * It rewinds releases, so it runs alone. */
let db: pg.Client
beforeAll(async () => {
  const url = new URL(process.env.GUGU_INTEGRATION_DATABASE_URL ?? '')
  if (!['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) throw Error('dropChannelConnectionsRollback requires disposable loopback PostgreSQL')
  db = new pg.Client({ connectionString: url.href }); await db.connect()
})
afterAll(async () => { await db?.end() })
beforeEach(async () => { await db.query('BEGIN') })
afterEach(async () => { await db.query('ROLLBACK') })

const shape = async () => (await db.query(`SELECT c.relrowsecurity AS rls, c.relowner::regrole::text AS owner, c.relacl::text AS acl,
    (SELECT array_agg(pg_get_constraintdef(oid) ORDER BY conname) FROM pg_constraint WHERE conrelid=c.oid) AS constraints,
    (SELECT array_agg(indexdef ORDER BY indexname) FROM pg_indexes WHERE schemaname='chat' AND tablename='channel_connections') AS indexes
  FROM pg_class c WHERE c.oid=to_regclass('chat.channel_connections')`)).rows[0]

it('is gone as installed; the rollback brings it back and installing takes it again', async () => {
  expect(await shape()).toBeUndefined()
  await rewindLaterReleases(db, { through: 'rollback-drop-channel-connections.sql' })
  const back = await shape()
  expect(back).toMatchObject({ rls: true, owner: 'postgres' })
  expect(back.constraints).toHaveLength(4)
  expect(back.indexes).toHaveLength(2)
  await db.query(readFileSync(new URL('../../../supabase/migrations/20270101001100_drop_channel_connections.sql', import.meta.url), 'utf8'))
  expect(await shape()).toBeUndefined()
})
