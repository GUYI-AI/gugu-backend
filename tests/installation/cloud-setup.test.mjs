import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../../', import.meta.url))

test('Cloud setup ends with the server address and public key, never the server key or token', () => {
  const env = {
    PATH: process.env.PATH, SUPABASE_PROJECT_REF: 'fixtureref01', SUPABASE_ACCESS_TOKEN: 'fixture-access-token',
    FIXTURE_ANON: 'fixture-public-anon-key', FIXTURE_SERVICE: 'fixture-service-role-key',
  }
  const output = execFileSync(process.execPath,
    ['--import', './tests/installation/cloud-setup-fixture.mjs', 'scripts/setup.mjs'],
    { cwd: root, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
  const lines = output.trimEnd().split('\n')
  assert.deepEqual(lines.slice(-2), [
    'Enter this server address in the Gugu client: https://fixtureref01.supabase.co',
    'Public key, only for building your own client: fixture-public-anon-key',
  ])
  assert.doesNotMatch(output, /fixture-service-role-key|fixture-access-token/)
})

test('A failed CLI command names itself and gives its own reason, without the token or any key', () => {
  const secret = ['sb', 'secret', 'fixture-new-key'].join('_'), jwt = 'eyJmaXh0dXJl.eyJmaXh0dXJl.c2ln'
  const env = {
    PATH: process.env.PATH, SUPABASE_PROJECT_REF: 'fixtureref01', SUPABASE_ACCESS_TOKEN: 'fixture-access-token',
    FIXTURE_ANON: 'fixture-public-anon-key', FIXTURE_SERVICE: 'fixture-service-role-key',
    FIXTURE_CLI_STDERR: `unexpected deploy status 503: upstream unavailable (fixture-access-token ${secret} ${jwt})`,
  }
  const result = spawnSync(process.execPath,
    ['--import', './tests/installation/cloud-setup-fixture.mjs', 'scripts/setup.mjs'], { cwd: root, env, encoding: 'utf8' })
  assert.equal(result.status, 1)
  const printed = result.stdout + result.stderr
  assert.match(printed, /Supabase CLI functions deploy attachments failed \(exit 1\): unexpected deploy status 503: upstream unavailable/)
  for (const value of ['fixture-access-token', 'fixture-service-role-key', secret, jwt]) assert.ok(!printed.includes(value))
})

test('A caller can follow the steps and keep the terminal lines to itself', () => {
  const script = `import { installCloud } from './scripts/setup-cloud.mjs'
    const steps = [], lines = []
    const { publicUrl } = await installCloud({ ref: 'fixtureref01', token: 'fixture-access-token', onStep: (...step) => steps.push(step), log: (line) => lines.push(line), warn: (line) => lines.push(line) })
    process.stdout.write(JSON.stringify({ steps, lines: lines.length, publicUrl }))`
  const env = { PATH: process.env.PATH, FIXTURE_ANON: 'fixture-public-anon-key', FIXTURE_SERVICE: 'fixture-service-role-key' }
  const output = execFileSync(process.execPath, ['--import', './tests/installation/cloud-setup-fixture.mjs', '--input-type=module', '--eval', script], { cwd: root, env, encoding: 'utf8' })
  const { steps, lines, publicUrl } = JSON.parse(output)
  assert.equal(publicUrl, 'https://fixtureref01.supabase.co')
  assert.deepEqual(steps, [['database', 0, 1], ...Array.from({ length: 7 }, (_, done) => ['functions', done, 7])])
  assert.ok(lines > 0)
})
