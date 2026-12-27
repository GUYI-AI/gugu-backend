import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { offlinePackage, sourceCommit } from '../../../scripts/offline-package.mjs'

let dir: string
beforeEach(() => { dir = mkdtempSync(path.join(tmpdir(), 'package-')); mkdirSync(path.join(dir, 'backend')) })
afterEach(() => rmSync(dir, { recursive: true, force: true }))

it('is nothing in an ordinary checkout', () => expect(offlinePackage(path.join(dir, 'backend'))).toBeNull())

it('loads the images only when one is missing', async () => {
  writeFileSync(path.join(dir, 'gugu-package.json'), JSON.stringify({ images: ['a/db:1', 'gugu-files:2'], commits: {} }))
  const asked: string[][] = []
  const docker = (here: string) => (...args: string[]) => { asked.push(args); return here }
  await offlinePackage(path.join(dir, 'backend'))!.load(docker('a/db:1\ngugu-files:2\nother:3\n'))
  expect(asked.map(args => args[0])).toEqual(['image'])
  await offlinePackage(path.join(dir, 'backend'))!.load(docker('a/db:1\n'))
  expect(asked.at(-1)).toEqual(['load', '-q', '-i', path.join(dir, 'images.tar')])
  asked.length = 0
  // A backup needs one of them.
  await offlinePackage(path.join(dir, 'backend'))!.load(docker('a/db:1\n'), ['a/db:1'])
  expect(asked.map(args => args[0])).toEqual(['image'])
})

it('knows the commit of a package and of a checkout, never that of a repository around the source', () => {
  const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t.test', ...args], { cwd, encoding: 'utf8' }).trim()
  const backend = path.join(dir, 'backend')
  git(dir, 'init', '-q'); git(dir, 'commit', '-q', '--allow-empty', '-m', 'around')
  expect(() => sourceCommit(backend)).toThrow(/neither/)
  git(backend, 'init', '-q'); git(backend, 'commit', '-q', '--allow-empty', '-m', 'own')
  expect(sourceCommit(backend)).toBe(git(backend, 'rev-parse', 'HEAD'))
  writeFileSync(path.join(dir, 'gugu-package.json'), JSON.stringify({ images: [], commits: { backend: 'packaged' }, clientVersion: '0.3.40' }))
  expect(sourceCommit(backend)).toBe('packaged')
  expect(offlinePackage(backend)!.clientVersion).toBe('0.3.40')
})

it('packages every script the commands of a server need', () => {
  const read = new Set<string>()
  const follow = (file: string) => {
    if (read.has(file)) return
    read.add(file)
    for (const [, name] of readFileSync(file, 'utf8').matchAll(/from ['"](\.\/[^'"]+)['"]/g)) follow(path.join('scripts', name))
  }
  for (const name of ['setup', 'backup', 'restore']) follow(`scripts/${name}-linux.mjs`)
  const packaged = readFileSync('scripts/package-linux.mjs', 'utf8')
  for (const file of read) expect(packaged).toContain(`'${path.basename(file, '.mjs')}'`)
})
