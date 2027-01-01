import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { backupMissing, loadExtension } from '../../../scripts/setup-extension.mjs'

const root = fileURLToPath(new URL('../../../', import.meta.url))
let dir: string
beforeEach(() => { dir = mkdtempSync(path.join(tmpdir(), 'extension-')) })
afterEach(() => rmSync(dir, { recursive: true, force: true }))

function checkout(name: string, { shared = 'mine.ts', url = '/team/page', service = '' } = {}) {
  mkdirSync(path.join(dir, 'functions', name), { recursive: true })
  mkdirSync(path.join(dir, 'functions/_shared'))
  writeFileSync(path.join(dir, 'functions', name, 'index.ts'), '')
  writeFileSync(path.join(dir, 'functions/_shared', shared), '')
  writeFileSync(path.join(dir, 'page.html'), '')
  writeFileSync(path.join(dir, 'gugu-extension.mjs'), `export const extension = {
    functions: { directory: ${JSON.stringify(path.join(dir, 'functions'))}, names: ['${name}'] },
    pages: { directory: ${JSON.stringify(dir)}, routes: { '${url}': 'page.html' } },
    services: ${service ? `[{ name: '${service}', directory: ${JSON.stringify(dir)}, entry: 'server.mjs' }]` : '[]'} }`)
  return loadExtension(dir, root)
}

it('takes the sample extension, and no extension at all', async () => {
  expect((await loadExtension(path.join(root, 'tests/fixtures/extension'), root)).capabilities).toEqual(['sample_extension'])
  expect(await loadExtension(undefined, root)).toBeNull()
  await expect(loadExtension(dir, root)).rejects.toThrow(/gugu-extension\.mjs/)
})
it('refuses a function the backend has', () => expect(checkout('attachments')).rejects.toThrow(/both have a function attachments/))
it('refuses to replace the entry point of all functions', () => expect(checkout('main')).rejects.toThrow(/both have a function main/))
it('refuses a shared file the backend has', () => expect(checkout('own', { shared: 'project-keys.ts' })).rejects.toThrow(/both have _shared\/project-keys\.ts/))
it('refuses a page in front of the API', () => expect(checkout('own', { url: '/auth/v1' })).rejects.toThrow(/cannot serve \/auth\/v1/))
it('refuses a service in place of one of the backend', () => expect(checkout('own', { service: 'gugu-files' })).rejects.toThrow(/cannot add a service gugu-files/))
it('refuses a service whose program is not there', () => expect(checkout('own', { service: 'gugu-own' })).rejects.toThrow(/has no service gugu-own/))

it('counts only a backup from the last day that is still there', () => {
  const now = Date.parse('2026-12-26T12:00:00Z'), file = path.join(dir, 'backup')
  const record = (at: string) => writeFileSync(path.join(dir, '.gugu-backup.json'), JSON.stringify({ at, file, bytes: 4 }))
  expect(backupMissing(dir, now)).toMatch(/No backup/)
  record('2026-12-26T01:00:00Z')
  expect(backupMissing(dir, now)).toMatch(/no longer at/)
  writeFileSync(file, 'data')
  expect(backupMissing(dir, now)).toBe('')
  record('2026-12-25T11:59:00Z')
  expect(backupMissing(dir, now)).toMatch(/more than a day old/)
})
