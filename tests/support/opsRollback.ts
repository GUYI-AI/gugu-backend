import { readFileSync } from 'node:fs'
import { later, rollbackFile } from './syncModelReleases.mjs'

// Some fixtures use a narrow query client instead of the full pg.Client.
type Database = { query(sql: string, values?: unknown[]): Promise<{ rows: Record<string, unknown>[] }> }

const names = new Map(later.map(version => [rollbackFile(version), version]))

function script(file: string) {
  if (!/^rollback-[a-z0-9-]+\.sql$/.test(file)) throw new Error('Invalid rollback file: ' + file)
  return readFileSync(new URL('../../ops/' + file, import.meta.url), 'utf8')
}

type Step = ({ through: string | readonly string[] } | { refuse: string }) & {
  // Installation checks can run the complete file. The timed lock test must see its first refusal.
  execution?: 'standalone' | 'once'
}

async function runOpsRollback(db: Database, file: string, execution?: Step['execution']) {
  const source = script(file)
  if (execution === 'standalone') return db.query(source)
  const sql = source.replace(/^COMMIT;$/gm, '').replace(/^BEGIN;$/gm, '')
  // The operator runs a rollback after the writes before it committed: run what a commit would, so ALTER TABLE is allowed.
  await db.query('SET CONSTRAINTS ALL IMMEDIATE; SET CONSTRAINTS ALL DEFERRED')
  if (execution === 'once') return db.query(sql)
  // The operator retries a refused all-at-once lock. Never retry another SQL error.
  for (let attempt = 1; ; attempt++) {
    await db.query('SAVEPOINT ops_rollback_attempt')
    try {
      const result = await db.query(sql)
      await db.query('RELEASE SAVEPOINT ops_rollback_attempt')
      return result
    } catch (error) {
      await db.query('ROLLBACK TO SAVEPOINT ops_rollback_attempt')
      if ((error as { code?: string }).code !== '55P03' || attempt === 50) throw error
      await new Promise((resolve) => setTimeout(resolve, 50 + Math.random() * 200))
    }
  }
}

// A string stops *before* the named release and returns the rewound suffix in replay order.
// A through step includes the target, even if its absence should make the real guard fail.
// A refusal probe must exercise the guard with the deliberately invalid ledger intact.
export function rewindLaterReleases(db: Database, after?: string): Promise<string[]>
export function rewindLaterReleases(db: Database, step: Step): Promise<unknown>
export async function rewindLaterReleases(db: Database, request: string | Step = ''): Promise<unknown> {
  if (typeof request !== 'string') {
    if ('refuse' in request) return runOpsRollback(db, request.refuse, request.execution)
    const files = typeof request.through === 'string' ? [request.through] : request.through
    let result
    for (const file of files) {
      const target = names.get(file)
      // A standalone rewind commits each later rollback on its own too: no savepoint outside a transaction.
      if (target) await rewindAfter(db, target, request.execution === 'standalone' ? 'standalone' : undefined)
      result = await runOpsRollback(db, file, request.execution)
    }
    return result
  }
  return rewindAfter(db, request)
}

async function rewindAfter(db: Database, request: string, execution?: 'standalone') {
  const { rows } = await db.query('SELECT version FROM gugu_install.releases WHERE version = ANY($1::text[])', [later])
  const present = new Set(rows.map(row => row.version))
  const installed = later.filter(name => name > request && present.has(name))
  for (const name of installed.toReversed()) await runOpsRollback(db, rollbackFile(name), execution)
  return installed
}
