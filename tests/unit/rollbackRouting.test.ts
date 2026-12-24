import { readdirSync, readFileSync } from 'node:fs'
import { relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'
import { expect, it } from 'vitest'
import { rewindLaterReleases } from '../support/opsRollback'
import { later } from '../support/syncModelReleases.mjs'

const tests = fileURLToPath(new URL('../', import.meta.url))

function violations(path: string, source: string) {
  const found: string[] = []
  if (!/runOps|rollback-|rollbackFile/.test(source)) return found
  const file = ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true)
  const report = (node: ts.Node) => found.push(path + ':' + (file.getLineAndCharacterOfPosition(node.getStart()).line + 1))
  function visit(node: ts.Node) {
    if (ts.isIdentifier(node) && /^(?:runOps|runOpsRollback)$/.test(node.text)) report(node)
    if (ts.isStringLiteralLike(node) || ts.isTemplateExpression(node)) {
      const value = ts.isTemplateExpression(node) ? node.getText().slice(1, -1) : node.text
      if (/(?:^|\/)ops\/rollback-/.test(value) ||
          (value.includes('ops/${rollbackFile(') && ts.findAncestor(node.parent, parent =>
            ts.isCallExpression(parent) && /\breadFile(?:Sync)?$/.test(parent.expression.getText())))) report(node)
      else if (/^(?:.*\/)?rollback-.*\.sql$/.test(value)) {
        const call = ts.findAncestor(node.parent, ts.isCallExpression)
        // Named targets stay inside the shared fixture.
        // The owner-mode psql command operates on a scratch schema without a release ledger.
        if (call && call.expression.getText() !== 'rewindLaterReleases' &&
            !(call.expression.getText() === 'psql' && value === 'rollback-owner-connection-api.sql')) report(node)
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(file)
  return found
}

// @@@rollback-scan-timeout - this case parses every test file that names a rollback (58 files, ~1 MB) with the TypeScript
// parser, which is CPU-bound: 0.6-0.9 s on an idle runner, 3.8 s on a busy 16-vCPU shared runner, 5.9 s and 7.7 s there
// with the load average up to 11. The parse is a fixed cost: a tighter pre-filter keeps the large files (they call
// rewindLaterReleases and must be read) and the time stays the same. 20 s is 2.5x the slowest measured run; only this case
// gets it, because the other cases stay within the default 5 s.
it('routes release rollback execution through rewindLaterReleases', { timeout: 20_000 }, () => {
  const found: string[] = []
  for (const entry of readdirSync(tests, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile() || !/\.[cm]?[jt]sx?$/.test(entry.name)) continue
    const file = resolve(entry.parentPath, entry.name)
    const path = relative(tests, file).replaceAll('\\', '/')
    if (path === 'support/opsRollback.ts' || file === fileURLToPath(import.meta.url)) continue
    found.push(...violations(path, readFileSync(file, 'utf8')))
  }
  expect(found.sort(), 'Use rewindLaterReleases for release rollbacks').toEqual([])
})

it('keeps every later release in the chronological rewind list', () => {
  const versions = readdirSync(resolve(tests, '../supabase/migrations')).filter(f => f.endsWith('.sql') && !f.endsWith('_foundation.sql'))
    .map(f => f.slice(0, -4)).sort()
  expect(later).toEqual(versions)
})

it('detects inline and deferred scripts, including a direct rollback import', () => {
  for (const sample of [
    "import { runOpsRollback as undo } from '../../support/opsRollback'",
    'await runOps(db, file)',
    "await db.query(readFileSync(new URL('../../../ops/rollback-probe.sql', import.meta.url), 'utf8'))",
    "const file = '../../../ops/rollback-probe.sql'\nawait query(readFileSync(file))",
    "await db.query(script('rollback-probe.sql'))",
    'await query(readFileSync(new URL(`../../ops/${rollbackFile(name)}`, import.meta.url)))',
  ]) expect(violations('fixture.ts', sample)).toContain('fixture.ts:1')
  expect(violations('fixture.ts', "await rewindLaterReleases(db, { through: 'rollback-probe.sql' })")).toEqual([])
})

it('undoes only installed successors, newest first, before running a guarded target', async () => {
  const installed = ['20261219182000_service_signed_download', '20261219182500_close_message_retraction',
    '20261219183000_one_folder_file_put']
  const reversed = installed.toReversed()
  const seen: string[] = []
  const db = {
    async query(sql: string, values?: unknown[]) {
      if (sql.startsWith('SELECT version FROM gugu_install.releases')) {
        const allowed = values![0] as string[]
        return { rows: installed.filter(name => allowed.includes(name)).map(version => ({ version })) }
      }
      const target = sql.match(/DELETE FROM gugu_install\.releases WHERE version = '([^']+)'/)?.[1]
      if (target) {
        if (installed.at(-1) !== target) throw Error('later release installed')
        seen.push(installed.pop()!)
      }
      return { rows: [] }
    },
  }
  await expect(rewindLaterReleases(db, { refuse: 'rollback-service-signed-download.sql' }))
    .rejects.toThrow('later release installed')
  expect(seen).toEqual([])
  await rewindLaterReleases(db, { through: 'rollback-service-signed-download.sql' })
  expect(seen).toEqual(reversed)
})

it('a standalone rewind runs every later rollback standalone too; the default one keeps the savepoint retry', async () => {
  const run = async (execution?: 'standalone') => {
    const installed = ['20261219182000_service_signed_download', '20261219182500_close_message_retraction',
      '20261219183000_one_folder_file_put']
    const sent: string[] = []
    const db = {
      async query(sql: string, values?: unknown[]) {
        if (sql.startsWith('SELECT version FROM gugu_install.releases')) {
          const allowed = values![0] as string[]
          return { rows: installed.filter(name => allowed.includes(name)).map(version => ({ version })) }
        }
        sent.push(sql)
        const target = sql.match(/DELETE FROM gugu_install\.releases WHERE version = '([^']+)'/)?.[1]
        if (target) installed.splice(installed.indexOf(target), 1)
        return { rows: [] }
      },
    }
    await rewindLaterReleases(db, { through: 'rollback-service-signed-download.sql', ...(execution ? { execution } : {}) })
    expect(installed).toEqual([])
    return sent.filter(sql => sql.includes('DELETE FROM gugu_install.releases'))
      .map(sql => ({ savepoint: sent[sent.indexOf(sql) - 1] === 'SAVEPOINT ops_rollback_attempt',
        whole: /^BEGIN;$/m.test(sql) && /^COMMIT;$/m.test(sql) }))
  }
  // Outside a transaction a SAVEPOINT is an error: each later rollback must carry its own BEGIN and COMMIT.
  const standalone = await run('standalone')
  expect(standalone).toHaveLength(3)
  expect(standalone).toEqual(standalone.map(() => ({ savepoint: false, whole: true })))
  const nested = await run()
  expect(nested).toEqual(nested.map(() => ({ savepoint: true, whole: false })))
})
