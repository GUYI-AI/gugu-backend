import { describe, expect, it } from 'vitest'
import { installReleases, isStandalone, releases } from '../../../scripts/foundation.mjs'

/** A database that commits each release block on its own and stops the request at the first failing one. */
function database(failing?: string) {
  const ledger = new Map<string, string>()
  const sent: string[] = []
  const query = async (sql: string) => {
    sent.push(sql)
    if (sql.startsWith('SELECT version,digest')) return [...ledger].map(([version, digest]) => ({ version, digest }))
    if (sql.startsWith('SELECT indisvalid')) return sent.at(-2)?.startsWith('SELECT') ? [] : [{ indisvalid: true, indisready: true }]
    if (sql.startsWith('SELECT convalidated')) return [{ convalidated: true }]
    for (const [, version, digest] of sql.matchAll(/INSERT INTO gugu_install\.releases\(version,digest\) VALUES\('([^']+)','([^']+)'\)/g)) {
      if (version === failing) throw Object.assign(new Error('relation is missing'), { code: '42P01' })
      ledger.set(version, digest)
    }
    return []
  }
  return { ledger, sent, query }
}
const blocks = (sql: string) => sql.match(/INSERT INTO gugu_install\.releases\(version,digest\) VALUES/g)?.length ?? 0

describe('batched releases', () => {
  it('installs every release in order with far fewer requests, and never batches a standalone statement', async () => {
    const f = database()
    const seen: string[] = []
    const { applied } = await installReleases(f.query, { batchSize: 25, onRelease: (version) => seen.push(version) })
    expect(applied).toEqual(releases.map((r) => r.version))
    expect(seen).toEqual(applied)
    expect([...f.ledger.keys()]).toEqual(applied)
    expect(Math.max(...f.sent.map(blocks))).toBeLessThanOrEqual(25)
    expect(f.sent.length).toBeLessThan(releases.length / 2)
    for (const release of releases.filter(isStandalone)) expect(f.sent).toContain(release.sql)
  })
  it('keeps the releases before a failure, names the failed one and resumes from it', async () => {
    const at = releases.findIndex((r, i) => i > 5 && releases.slice(i - 5, i + 3).every((x) => !isStandalone(x)))
    const f = database(releases[at].version)
    await expect(installReleases(f.query, { batchSize: 25 })).rejects.toMatchObject({
      code: '42P01', message: `Release ${releases[at].version} (${at + 1} of ${releases.length}) failed: relation is missing`,
    })
    expect([...f.ledger.keys()]).toEqual(releases.slice(0, at).map((r) => r.version))
    const retry = database()
    for (const [version, digest] of f.ledger) retry.ledger.set(version, digest)
    expect((await installReleases(retry.query, { batchSize: 25 })).applied[0]).toBe(releases[at].version)
  })
})
