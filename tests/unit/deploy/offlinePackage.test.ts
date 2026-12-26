import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { offlinePackage } from '../../../scripts/offline-package.mjs'

let dir: string
beforeEach(() => { dir = mkdtempSync(path.join(tmpdir(), 'package-')); mkdirSync(path.join(dir, 'backend')) })
afterEach(() => rmSync(dir, { recursive: true, force: true }))

it('is nothing in an ordinary checkout', () => expect(offlinePackage(path.join(dir, 'backend'))).toBeNull())

it('loads the images only when one is missing', async () => {
  writeFileSync(path.join(dir, 'gugu-package.json'), JSON.stringify({ images: ['a/db:1', 'gugu-files:2'] }))
  const asked: string[][] = []
  const docker = (here: string) => (...args: string[]) => { asked.push(args); return here }
  await offlinePackage(path.join(dir, 'backend'))!.load(docker('a/db:1\ngugu-files:2\nother:3\n'))
  expect(asked.map(args => args[0])).toEqual(['image'])
  await offlinePackage(path.join(dir, 'backend'))!.load(docker('a/db:1\n'))
  expect(asked.at(-1)).toEqual(['load', '-q', '-i', path.join(dir, 'images.tar')])
})
