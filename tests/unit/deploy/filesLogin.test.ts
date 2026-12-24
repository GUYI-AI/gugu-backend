import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { expect, it, onTestFinished } from 'vitest'
import { configureFiles } from '../../../scripts/setup-files.mjs'

function fixture() {
  const stack = mkdtempSync(path.join(tmpdir(), 'files-login-'))
  onTestFinished(() => rmSync(stack, { recursive: true, force: true }))
  const dir = path.join(stack, 'volumes/gugu-files/private')
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const url = path.join(dir, 'db-url')
  const ddl: string[] = []
  let installed = false
  const db = {
    async query(sql: string) {
      if (sql.includes('FROM pg_roles')) return { rowCount: installed ? 1 : 0, rows: [{ restricted: true, member: true }] }
      if (sql.includes('scram_iterations')) return { rows: [{ iterations: 8192 }] }
      if (sql.startsWith('CREATE ROLE')) ddl.push(sql)
      if (sql === 'COMMIT') {
        expect(existsSync(url)).toBe(false)
        installed = true
      }
      return { command: sql }
    },
  }
  const run = (query = db.query) => configureFiles({ query }, stack, '{"keys":[{}]}')
  return { run, dir, url, ddl, query: db.query }
}

it('never publishes a failed login and can retry with a verifier instead of a plaintext password', async () => {
  const { run, dir, url, ddl, query } = fixture()
  const cause = new Error('commit rejected')
  let rolledBack = false
  await expect(run(async sql => {
    if (sql === 'COMMIT') throw cause
    if (sql === 'ROLLBACK') rolledBack = true
    return query(sql)
  })).rejects.toMatchObject({ cause })
  expect(rolledBack).toBe(true)
  expect(readdirSync(dir)).toEqual([])
  await run()
  const login = readFileSync(url, 'utf8')
  const secret = new URL(login).password
  // Only assert booleans and counts so a failure cannot print credentials.
  expect(ddl.length).toBe(2)
  expect(ddl.every(sql => sql.includes("PASSWORD 'SCRAM-SHA-256$8192:") && !sql.includes(secret))).toBe(true)
  await run()
  expect(ddl.length).toBe(2)
  expect(readFileSync(url, 'utf8') === login).toBe(true)
})

it('recovers a committed login after interruption before publication without creating it again', async () => {
  const { run, url, ddl } = fixture()
  await run()
  const original = readFileSync(url)
  renameSync(url, url + '.pending')
  await run()
  expect(existsSync(url + '.pending')).toBe(false)
  expect(readFileSync(url).equals(original)).toBe(true)
  expect(ddl.length).toBe(1)
})
