import { describe, expect, it } from 'vitest'
import { installReleases, releaseFromFile, releases } from '../../../scripts/foundation.mjs'

// No published release validates a constraint now; these stand for the next pair: NOT VALID, then the validation.
const replacement = releaseFromFile('20980101000000_probe_check.sql',
  'ALTER TABLE identity.users ADD CONSTRAINT probe_check CHECK (id IS NOT NULL) NOT VALID;\n')
const validation = releaseFromFile('20980101000001_validate_probe_check.sql',
  '-- gugu:transaction off\nALTER TABLE identity.users VALIDATE CONSTRAINT probe_check;\n')
const index = releaseFromFile('20980101000002_probe_concurrent.sql',
  '-- gugu:transaction off\nCREATE INDEX CONCURRENTLY IF NOT EXISTS probe_idx ON chat.messages (id);\n')
releases.push(replacement, validation)

function fixture({ fail = false, verified = true, missingReplacement = false } = {}) {
  const ledger = new Map(releases.filter((r) => r !== validation && (!missingReplacement || r !== replacement)).map((r) => [r.version, r.digest]))
  const sent: string[] = []
  const query = async (sql: string) => {
    sent.push(sql)
    if (sql.startsWith('SELECT version,digest')) return [...ledger].map(([version,digest]) => ({ version,digest }))
    if (sql.startsWith('SELECT convalidated')) return [{ convalidated: verified }]
    if (sql === validation.sql) {
      if (fail) throw new Error('check violation')
    } else {
      expect(sql).not.toContain('VALIDATE CONSTRAINT')
      const record = /INSERT INTO gugu_install.releases\(version,digest\) VALUES\('([^']+)','([^']+)'\)/.exec(sql)
      if (record) ledger.set(record[1], record[2])
    }
    return []
  }
  return { ledger, sent, query }
}

describe('a constraint validation release', () => {
  it('commits the NOT VALID check, then validates outside its transaction', async () => {
    const f = fixture({ missingReplacement: true })
    expect((await installReleases(f.query)).applied).toEqual([replacement.version, validation.version])
    const validate = f.sent.indexOf(validation.sql)
    expect(f.sent[validate - 1]).toMatch(/COMMIT;\s*$/)
    expect(f.sent[validate + 1]).toContain('SELECT convalidated')
    expect(f.sent[validate + 2]).toContain(`VALUES('${validation.version}','${validation.digest}')`)
    expect((await installReleases(f.query)).applied).toEqual([])
  })
  it.each([{ deferNontransactional: true }, { deferConcurrentIndexes: true }])('defers validation inside an official outer transaction: %j', async (options) => {
    const f = fixture({ missingReplacement: true })
    expect((await installReleases(f.query, options)).applied).toEqual([replacement.version])
    expect(f.sent).not.toContain(validation.sql)
    expect((await installReleases(f.query)).applied).toEqual([validation.version])
  })
  it('leaves a failed or unverified validation unrecorded', async () => {
    for (const options of [{ fail: true }, { verified: false }]) {
      const f = fixture(options)
      await expect(installReleases(f.query)).rejects.toThrow()
      expect(f.ledger.has(validation.version)).toBe(false)
    }
  })
  it('retries validation after its ledger write was interrupted', async () => {
    const f = fixture()
    await expect(installReleases(async (sql: string) => {
      if (sql.includes(`VALUES('${validation.version}'`)) throw new Error('connection lost')
      return f.query(sql)
    })).rejects.toThrow('connection lost')
    expect((await installReleases(f.query)).applied).toEqual([validation.version])
  })
  it.each([
    'ALTER TABLE identity.users VALIDATE CONSTRAINT probe_check; SELECT 1;',
    'ALTER TABLE identity.users VALIDATE CONSTRAINT probe_check, DROP COLUMN id;',
    'BEGIN; ALTER TABLE identity.users VALIDATE CONSTRAINT probe_check; COMMIT;',
  ])('refuses extra statements or ALTER actions before connecting: %s', (statement) => {
    expect(() => releaseFromFile(validation.version + '.sql', '-- gugu:transaction off\n' + statement + '\n')).toThrow(/Nontransactional release must contain one/)
  })
  it.each(['\r', '\r\n'])('recognizes a standalone directive and statement with %j line endings', (ending) => {
    const sql = validation.sql.replace(/\n/g, ending)
    const release = releaseFromFile(validation.version + '.sql', sql)
    expect(release.constraintValidation).toEqual(validation.constraintValidation)
    expect(release.sql).toBe(sql)
  })
  it.each([validation, index])('rejects SQL hidden after a CR line comment in $version', (release) => {
    expect(() => releaseFromFile(release.version + '.sql', release.sql + '-- ignored\rSELECT 158;\n')).toThrow(/Nontransactional release must contain one/)
  })
  it.each([
    "CREATE INDEX CONCURRENTLY IF NOT EXISTS test_idx ON chat.workspace_items (id)\n/*\n-- */; SELECT 158; /*\n*/\n;\n",
    "CREATE INDEX CONCURRENTLY IF NOT EXISTS test_idx ON chat.workspace_items ((length('\n-- '))); SELECT 158; SELECT '\nx';\n",
  ])('does not erase comment-looking lines inside SQL body contexts', (body) => {
    expect(() => releaseFromFile(index.version + '.sql', '-- gugu:transaction off\n' + body)).toThrow(/Nontransactional release must contain one/)
  })
})
