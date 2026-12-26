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

  it('installs later releases on a database that recorded the withdrawn consent release', async () => {
    const consent = '20261225050000_terms_consent'
    const later = releases.filter((r) => r.version > consent)
    expect(releases.map((r) => r.version)).not.toContain(consent)
    expect(later.length).toBeGreaterThan(0)
    const behind = async (sql: string) =>
      sql.startsWith('SELECT version,digest')
        ? [...releases.filter((r) => r.version < consent).map((r) => ({ version: r.version, digest: r.digest })),
          { version: consent, digest: 'recorded' }]
        : []
    expect((await pendingReleases(behind)).map((r) => r.version)).toEqual(later.map((r) => r.version))
  })

  it('installs what is left on a database that recorded the withdrawn phone sign-in release', async () => {
    const phone = '20261225010000_sign_in_by_phone'
    const removal = '20261225081000_phone_sign_in_and_terms_consent_removed'
    expect(releases.map((r) => r.version)).not.toContain(phone)
    const behind = async (sql: string) =>
      sql.startsWith('SELECT version,digest')
        ? [...releases.filter((r) => r.version < phone).map((r) => ({ version: r.version, digest: r.digest })),
          { version: phone, digest: 'recorded' }]
        : []
    expect((await pendingReleases(behind)).map((r) => r.version)).toContain(removal)
  })

  it('still refuses any other release this source does not know', async () => {
    await expect(pendingReleases(ledgerOf([moved, '20261222130001_unknown'])))
      .rejects.toThrow('Database has release 20261222130001_unknown that this source does not know')
  })
})
