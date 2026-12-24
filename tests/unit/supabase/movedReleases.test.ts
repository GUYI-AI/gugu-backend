import { describe, expect, it } from 'vitest'
import { installReleases, pendingReleases, releases } from '../../../scripts/foundation.mjs'

const moved = '20261222130000_organization_colleagues'
const ledgerOf = (versions: string[]) => async (sql: string) =>
  sql.startsWith('SELECT version,digest')
    ? [...releases.map((r) => ({ version: r.version, digest: r.digest })), ...versions.map((version) => ({ version, digest: 'recorded' }))]
    : []

describe('releases that left this source', () => {
  it('upgrades a database that recorded one, without installing anything again', async () => {
    expect(releases.map((r) => r.version)).not.toContain(moved)
    expect(await pendingReleases(ledgerOf([moved]))).toEqual([])
    expect((await installReleases(ledgerOf([moved]))).applied).toEqual([])
  })

  it('still refuses any other release this source does not know', async () => {
    await expect(pendingReleases(ledgerOf([moved, '20261222130001_unknown'])))
      .rejects.toThrow('Database has release 20261222130001_unknown that this source does not know')
  })
})
