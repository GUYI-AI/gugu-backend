import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

// Runs the real scripts/test-db.mjs from a throwaway checkout, with fake `supabase` and `docker` that log their calls.
function stopWith(networks, owned = { containers: [], volumes: [], networks: [] }) {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'test-db-stop-'))) + '/'
  const project = 'gugucommunitytest' + createHash('sha256').update(root).digest('hex').slice(0, 10)
  try {
    mkdirSync(root + 'scripts'); mkdirSync(root + 'node_modules/.bin', { recursive: true }); mkdirSync(root + 'bin')
    copyFileSync(new URL('../../scripts/test-db.mjs', import.meta.url), root + 'scripts/test-db.mjs')
    const fake = (file, body) => { writeFileSync(file, '#!/bin/sh\necho "$(basename "$0") $*" >> ' + root + 'calls\n' + body); chmodSync(file, 0o755) }
    fake(root + 'node_modules/.bin/supabase', '')
    fake(root + 'bin/docker', `case "$1 $2" in
  "ps --all") printf '%s\\n' ${owned.containers.join(' ')} ;;
  "volume ls") printf '%s\\n' ${owned.volumes.join(' ')} ;;
  "network ls") case "$*" in
    *--filter*) printf '%s\\n' ${owned.networks.join(' ')} ;;
    *) printf '%s\\n' bridge ${networks.map((n) => n.replace('<project>', project)).join(' ')} ;;
  esac ;;
  "network inspect") echo '[{"Labels":{"org.gugu.test-checkout":"${project}"}}]' ;;
esac
`)
    mkdirSync(root + '.local/test-db/supabase', { recursive: true })
    writeFileSync(root + '.local/test-db/owner.json', JSON.stringify({ root, project, port: 64322 }))
    execFileSync(process.execPath, [root + 'scripts/test-db.mjs', 'stop'], { env: { ...process.env, PATH: root + 'bin:' + process.env.PATH }, stdio: 'pipe' })
    return { calls: readFileSync(root + 'calls', 'utf8').trim().split('\n'), left: existsSync(root + '.local/test-db'), project }
  } finally { rmSync(root, { recursive: true }) }
}

test('stop clears owner.json when the fixture network is already gone', () => {
  const { calls, left } = stopWith([])
  assert.equal(left, false)
  assert.ok(!calls.some((call) => call.startsWith('docker network rm')))
})

test('stop still removes the fixture network it owns', () => {
  const { calls, left, project } = stopWith(['<project>-loopback'])
  assert.equal(left, false)
  assert.ok(calls.includes(`docker network rm ${project}-loopback`))
})

test('stop removes only its own labelled objects, without the CLI and without any prune', () => {
  const { calls, project } = stopWith(['<project>-loopback'], { containers: ['c1', 'c2'], volumes: ['v1'], networks: ['n1'] })
  const filter = '--quiet --filter label=com.supabase.cli.project=' + project
  assert.deepEqual(calls, [
    `docker ps --all ${filter}`, 'docker stop c1 c2', 'docker rm c1 c2',
    `docker volume ls ${filter}`, 'docker volume rm v1',
    `docker network ls ${filter}`, 'docker network rm n1',
    'docker network ls --format {{.Name}}', `docker network inspect ${project}-loopback`, `docker network rm ${project}-loopback`,
  ])
})
