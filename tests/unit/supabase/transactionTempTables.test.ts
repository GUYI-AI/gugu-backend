import { describe, expect, it } from 'vitest'
import { releases } from '../../../scripts/foundation.mjs'

// A fresh installation runs the ordinary releases in one transaction. A temp table created with
// ON COMMIT DROP lives until that commit, so a later release creating the same name fails there,
// even though each release installs cleanly on a database that applies them one by one.
describe('release temp tables', () => {
  it('never leaves a temp table behind that a later release creates again', () => {
    const left = new Map<string, string>()
    const clashes: string[] = []
    for (const r of releases) {
      const sql = r.sql.replace(/--[^\n]*/g, '')
      for (const m of sql.matchAll(/CREATE\s+TEMP(?:ORARY)?\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?([a-z_][a-z_0-9]*)/gi)) {
        const name = m[1].toLowerCase()
        if (left.has(name)) clashes.push(`${r.version} creates ${name}, left behind by ${left.get(name)}`)
        const dropped = new RegExp(`DROP\\s+TABLE\\s+(?:IF\\s+EXISTS\\s+)?${name}\\b`, 'i').test(sql)
        if (dropped) left.delete(name)
        else left.set(name, r.version)
      }
    }
    expect(clashes).toEqual([])
  })
})
