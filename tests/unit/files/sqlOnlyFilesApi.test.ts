import { readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { describe, expect, it } from 'vitest'

/**
 * The file service's whole database contract is the files_api schema (20261220250000_files_api): every statement it
 * sends calls one files_api function, LISTENs on a files_* channel, or is the health check. No table, no community
 * function by name. A hosted deployment runs this code under a role that holds only EXECUTE on files_api, so a statement
 * outside it would be denied there and must not exist here either.
 */
const dir = fileURLToPath(new URL('../../../services/files/src/', import.meta.url))
const sources = readdirSync(dir).filter((name) => name.endsWith('.mjs')).map((name) => ({
  name,
  // Comments name tables and functions in prose; only code counts.
  code: readFileSync(path.join(dir, name), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"`])\/\/.*$/gm, '$1'),
}))

/** The first argument of every `.query(` call: the string literal it starts with (single, double or template quotes). */
function statements(code: string) {
  const found: string[] = []
  for (const match of code.matchAll(/\.query\(\s*(['"`])((?:\\.|(?!\1)[\s\S])*)\1/g)) found.push(match[2])
  return found
}

const ALLOWED = [
  /^SELECT (?:\* |[a-z_, ]+ )?FROM files_api\.[a-z_]+\([^;]*\)$/,
  /^SELECT files_api\.[a-z_]+\([^;]*\) AS [a-z]+$/,
  /^LISTEN files_[a-z_]+$/,
  /^SELECT 1$/,
]

describe('services/files sends SQL only through files_api', () => {
  it('every .query( call is a literal statement of an allowed shape', () => {
    const all = sources.flatMap(({ name, code }) => {
      const calls = (code.match(/\.query\(/g) ?? []).length
      const literal = statements(code)
      // A query built from a variable could hide any statement: every call must start with a literal.
      expect({ name, calls }).toEqual({ name, calls: literal.length })
      return literal.map((sql) => ({ name, sql: sql.replace(/\s+/g, ' ').trim() }))
    })
    expect(all.length).toBeGreaterThanOrEqual(15)
    expect(all.filter(({ sql }) => !ALLOWED.some((shape) => shape.test(sql)))).toEqual([])
  })

  it('no string in the code names a community schema object or a write statement', () => {
    for (const { name, code } of sources) {
      const strings = [...code.matchAll(/(['"`])((?:\\.|(?!\1)[\s\S])*)\1/g)].map((m) => m[2])
      expect({ name, found: strings.filter((s) =>
        /\b(?:chat|chat_private|identity|file_private|auth|hooks|storage|public)\.(?!mjs\b)[a-z_]+/.test(s)
        || /\b(?:UPDATE|INSERT|DELETE|TRUNCATE|CREATE|ALTER|DROP|GRANT|SET\s+ROLE)\b/.test(s)) })
        .toEqual({ name, found: [] })
    }
  })

  it('calls every files_api function it is granted, and no other', () => {
    const called = new Set(sources.flatMap(({ code }) => [...code.matchAll(/files_api\.([a-z_]+)\(/g)].map((m) => m[1])))
    expect([...called].sort()).toEqual(['compact_cold', 'compact_live', 'existing_items', 'item_epoch', 'load', 'marked_items',
      'open_grant', 'pin_state', 'recheck_grants', 'replace_stage', 'store', 'stored_row'])
  })
})
