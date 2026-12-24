import { readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { describe, expect, it } from 'vitest'

/**
 * PostgREST keys an RPC by name, so a reader of the migrations (the release contract's overload scan) counts the
 * signatures of identity.pull_agent_inbox_v2 that the migration text grants and drops, in order. 20261202120000 dropped
 * the six-argument form through dynamic SQL, which such a reader cannot see; 20261220320000 states that drop in plain
 * SQL. Read the same way, the migrations must leave the seven-argument form as the only one.
 */
const dir = fileURLToPath(new URL('../../supabase/migrations/', import.meta.url))
const SIX = 'text,text,bigint,integer,jsonb,bigint'
const SEVEN = `${SIX},boolean`

/** Each static GRANT or DROP on identity.pull_agent_inbox_v2, in migration order, with its argument types. */
function actions() {
  const found: { file: string; action: 'grant' | 'drop'; args: string }[] = []
  for (const file of readdirSync(dir).filter((name) => name.endsWith('.sql')).sort()) {
    const code = readFileSync(path.join(dir, file), 'utf8').replace(/--[^\n]*/g, '')
    const pattern = /\b(GRANT\s+EXECUTE\s+ON\s+FUNCTION|DROP\s+FUNCTION(?:\s+IF\s+EXISTS)?)\s+identity\.pull_agent_inbox_v2\s*\(([^)]*)\)/gi
    for (const match of code.matchAll(pattern)) {
      found.push({
        file,
        action: /^GRANT/i.test(match[1]) ? 'grant' : 'drop',
        args: match[2].split(',').map((arg) => arg.trim().split(/\s+/).at(-1)!.toLowerCase()).join(','),
      })
    }
  }
  return found
}

describe('identity.pull_agent_inbox_v2 read from the migration text', () => {
  it('ends with the six-argument form dropped and the seven-argument form granted', () => {
    const all = actions()
    expect(all.filter((a) => a.args === SIX).at(-1)).toMatchObject({
      file: '20261220320000_pull_agent_inbox_v2_one_overload.sql', action: 'drop',
    })
    expect(all.filter((a) => a.args === SEVEN).at(-1)?.action).toBe('grant')
    expect(new Set(all.map((a) => a.args))).toEqual(new Set([SIX, SEVEN]))
  })
})
