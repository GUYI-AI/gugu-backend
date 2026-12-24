import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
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
