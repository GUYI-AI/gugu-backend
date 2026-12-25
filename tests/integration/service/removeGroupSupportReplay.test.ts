import { readFileSync } from 'node:fs'
import { Client } from 'pg'
import { expect, it } from 'vitest'
import { rewindLaterReleases } from '../../support/opsRollback'

// The rollback of 20261224110000_remove_group_support only takes the release out of the ledger: the objects stay gone,
// and the next installation runs the file again. It must run on a database that no longer has any of them.
const release = '20261224110000_remove_group_support'

it('runs the removal again after its ledger rollback', async () => {
  const url = new URL(process.env.GUGU_INTEGRATION_DATABASE_URL ?? '')
  if (!['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)) throw new Error('requires disposable loopback PostgreSQL')
  const db = new Client({ connectionString: url.href })
  await db.connect()
  try {
    await db.query('BEGIN')
    await rewindLaterReleases(db, { through: 'rollback-remove-group-support.sql' })
    const ledger = await db.query('SELECT 1 FROM gugu_install.releases WHERE version=$1', [release])
    expect(ledger.rows).toEqual([])
    await db.query(readFileSync(new URL(`../../../supabase/migrations/${release}.sql`, import.meta.url), 'utf8'))
  } finally {
    await db.query('ROLLBACK')
    await db.end()
  }
})
