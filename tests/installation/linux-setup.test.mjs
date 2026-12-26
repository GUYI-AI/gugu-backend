import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs, { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { checkClientDir } from '../../scripts/setup-common.mjs'
import { checkPort, imageProgress, initializeStack, prepareStack, serviceStatus } from '../../scripts/setup-linux-stack.mjs'

function directory(t) {
  const root = mkdtempSync(path.join(tmpdir(), 'linux-install-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  return root
}

test('missing and empty paths point to template preparation without creating anything', t => {
  const empty = directory(t)
  assert.throws(() => prepareStack(path.join(empty, 'absent')), /First installation/)
  assert.throws(() => prepareStack(empty), /First installation/)
  assert.deepEqual(readdirSync(empty), [])
})

test('a missing template file preserves the existing stack', t => {
  const stack = directory(t)
  writeFileSync(path.join(stack, '.env'), 'custom')
  assert.throws(() => prepareStack(stack), /Missing stack file docker-compose.yml/)
  assert.deepEqual(readdirSync(stack), ['.env'])
  assert.equal(readFileSync(path.join(stack, '.env'), 'utf8'), 'custom')
})

test('an existing installation cannot be reinitialized without its settings', t => {
  const stack = directory(t)
  writeFileSync(path.join(stack, 'docker-compose.gugu.yml'), 'services: {}')
  assert.throws(() => prepareStack(stack), /Restore its original configuration/)
  assert.equal(existsSync(path.join(stack, '.env')), false)
})

function template(t) {
  const stack = directory(t)
  for (const file of ['docker-compose.yml', '.env.example', 'utils/generate-keys.sh', 'utils/add-new-auth-keys.sh', 'volumes/api/envoy/lds.template.yaml',
    'volumes/api/envoy/cds.yaml', 'volumes/api/envoy/envoy.yaml', 'volumes/api/envoy/docker-entrypoint.sh',
    'volumes/realtime/docker-entrypoint.sh', ...['realtime', 'webhooks', 'roles', 'jwt', '_supabase', 'logs', 'pooler'].map(f => 'volumes/db/' + f + '.sql')]) {
    const target = path.join(stack, file)
    mkdirSync(path.dirname(target), { recursive: true })
    writeFileSync(target, '')
    chmodSync(target, 0o644)
  }
  return stack
}

test('without .env, only missing and confirmed empty data directories permit initialization', t => {
  const stack = template(t)
  const data = path.join(stack, 'volumes/db/data')
  prepareStack(stack)
  assert.equal(existsSync(data), false)
  mkdirSync(data)
  prepareStack(stack)
  writeFileSync(path.join(data, '.partial'), 'keep')
  assert.throws(() => prepareStack(stack), /Restore the original \.env/)
  assert.equal(readFileSync(path.join(data, '.partial'), 'utf8'), 'keep')
  assert.equal(existsSync(path.join(stack, '.env')), false)
})

test('a dangling data link is not an absent directory', t => {
  const stack = template(t)
  symlinkSync('unmounted', path.join(stack, 'volumes/db/data'))
  assert.throws(() => prepareStack(stack), /Restore the original \.env/)
})

test('unreadable data blocks key generation but an upgrade with its .env need not list it', t => {
  const stack = template(t)
  const data = path.join(stack, 'volumes/db/data')
  mkdirSync(data)
  const list = fs.readdirSync
  let attempts = 0
  // Exercise the same error when the test runner is root.
  const denied = t.mock.method(fs, 'readdirSync', (dir, ...args) => {
    if (dir !== data) return list(dir, ...args)
    attempts++
    throw Object.assign(Error('permission denied'), { code: 'EACCES' })
  })
  syncBuiltinESMExports()
  t.after(() => {
    denied.mock.restore()
    syncBuiltinESMExports()
  })
  assert.throws(() => prepareStack(stack), /Restore the original \.env/)
  writeFileSync(path.join(stack, '.env'), 'existing')
  prepareStack(stack)
  assert.equal(attempts, 1)
  assert.equal(readFileSync(path.join(stack, '.env'), 'utf8'), 'existing')
})

test('an existing .env does not bypass the first database initialization check', t => {
  const stack = template(t)
  const sql = path.join(stack, 'volumes/db/webhooks.sql')
  assert.equal(statSync(sql).mode & 0o777, 0o644)
  chmodSync(sql, 0o600)
  writeFileSync(path.join(stack, '.env'), 'prepared')
  assert.throws(() => prepareStack(stack), /cannot read volumes\/db\/webhooks.sql/)
  mkdirSync(path.join(stack, 'volumes/db/data'))
  writeFileSync(path.join(stack, 'volumes/db/data/PG_VERSION'), '17')
  prepareStack(stack)
  assert.equal(statSync(sql).mode & 0o777, 0o600)
  assert.equal(readFileSync(path.join(stack, '.env'), 'utf8'), 'prepared')
})

test('an existing .env with template secrets is refused by key name only', t => {
  const stack = template(t)
  const sample = { POSTGRES_PASSWORD: 'example-a', JWT_SECRET: 'example-b', ANON_KEY: 'example-c', SERVICE_ROLE_KEY: 'example-d',
    S3_PROTOCOL_ACCESS_KEY_ID: 'example-e', S3_PROTOCOL_ACCESS_KEY_SECRET: 'example-f', DASHBOARD_PASSWORD: 'example-g' }
  const text = values => Object.entries(values).map(([key, value]) => key + '=' + value).join('\n')
  writeFileSync(path.join(stack, 'docker-compose.yml'), 'services:\n  api-gw:\n  db:\n    image: supabase/postgres:17.6\n')
  writeFileSync(path.join(stack, '.env.example'), text(sample))
  mkdirSync(path.join(stack, 'volumes/db/data'))
  writeFileSync(path.join(stack, 'volumes/db/data/PG_VERSION'), '17')
  writeFileSync(path.join(stack, '.env'), text({ ...sample, POSTGRES_PASSWORD: 'own-a', JWT_SECRET: 'own-b', ANON_KEY: 'own-c',
    SERVICE_ROLE_KEY: 'own-d', DASHBOARD_PASSWORD: 'own-g' }))
  const script = path.resolve(import.meta.dirname, '../../scripts/setup-linux.mjs')
  const result = spawnSync(process.execPath, [script, '--stack-dir', stack], { encoding: 'utf8' })
  assert.notEqual(result.status, 0)
  assert.match(result.stderr, /template values for S3_PROTOCOL_ACCESS_KEY_ID, S3_PROTOCOL_ACCESS_KEY_SECRET\. Read/)
  assert.match(result.stderr, /\n  S3_PROTOCOL_ACCESS_KEY_ID: openssl rand -hex 16\n  S3_PROTOCOL_ACCESS_KEY_SECRET: openssl rand -hex 32\n/)
  assert.doesNotMatch(result.stderr, /DASHBOARD_PASSWORD: openssl/)
  assert.doesNotMatch(result.stderr, /example-[a-g]/)
  assert.equal(existsSync(path.join(stack, 'docker-compose.gugu.yml')), false)
})

test('backend-only installation does not depend on the client source', t => {
  const root = directory(t)
  checkClientDir(undefined)
  assert.throws(() => checkClientDir(root), /Omit --client-dir/)
  for (const manifest of ['malformed', '{"name":"unrelated"}']) {
    writeFileSync(path.join(root, 'package.json'), manifest)
    assert.throws(() => checkClientDir(root), /Omit --client-dir/)
  }
  writeFileSync(path.join(root, 'package.json'), '{"name":"gugu"}')
  checkClientDir(root)
})

test('interrupted initialization never silently removes private settings or a backup', t => {
  const stack = directory(t)
  for (const name of ['.gugu-init', '.gugu-init.original-compose.yml']) {
    const marker = path.join(stack, name)
    if (name === '.gugu-init') mkdirSync(marker)
    else writeFileSync(marker, 'preserve')
    assert.throws(() => prepareStack(stack), /Interrupted setup/)
    if (name === '.gugu-init') assert.ok(statSync(marker).isDirectory())
    else assert.equal(readFileSync(marker, 'utf8'), 'preserve')
    rmSync(marker, { recursive: true })
  }
})

test('busy port identifies the first-install option and releases the check socket', async t => {
  const server = createServer()
  t.after(() => server.close())
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  await assert.rejects(checkPort(port, '--inbox-port'), /--inbox-port/)
  await new Promise(resolve => server.close(resolve))
  await checkPort(port, '--api-port')
  await checkPort(port, '--api-port')
})

test('image progress counts overlapping pulls once and reports the remaining wait', () => {
  const lines = []
  const progress = imageProgress({ auth: { image: 'private/auth:v1' } }, line => lines.push(line))
  progress.line(' db Pulling ')
  progress.line(' db Pulling ')
  progress.line(' Image private/auth:v1 Pulling ')
  progress.waiting(15, 'db, auth')
  progress.line(' db Pulled ')
  progress.line(' db Pulled ')
  progress.waiting(30, 'db, auth')
  progress.line(' Image private/auth:v1 Pulled ')
  progress.waiting(45, 'db, auth')
  assert.deepEqual(lines, [
    'Pulling image for db.', 'Pulling image for auth.',
    'Still pulling images for db, auth (15s in this step). Completed pulls: 0/2.',
    'Pulled image for db. Completed pulls: 1/2.',
    'Still pulling images for auth (30s in this step). Completed pulls: 1/2.',
    'Pulled image for auth. Completed pulls: 2/2.',
    'Still starting db, auth (45s in this step).',
  ])
})

test('a cached step has no pull count and a later step counts only its own pulls', () => {
  const lines = []
  const config = { db: { image: 'cached' }, rest: { image: 'missing' } }
  imageProgress(config, line => lines.push(line)).waiting(15, 'db')
  const next = imageProgress(config, line => lines.push(line))
  next.line('rest Pulling')
  next.line('rest Pulled')
  assert.deepEqual(lines, [
    'Still starting db (15s in this step).',
    'Pulling image for rest.',
    'Pulled image for rest. Completed pulls: 1/1.',
  ])
})

test('cached startup, layer IDs and private Docker diagnostics never become image reports', () => {
  const progress = imageProgress({ custom: { image: 'private/repo' } }, assert.fail)
  for (const line of ['db Running', 'abc123 Pulling fs layer', 'db Error private', 'db Pulling private',
    'custom Pulled', 'Image private/repo Pulling', 'Image unknown Pulled', 'db Skipped - Image is already present locally']) {
    progress.line(line)
  }
})

test('a refused download is explained in our own words', () => {
  const reason = line => {
    const progress = imageProgress({}, assert.fail)
    for (const each of ['gugu-inbox Error private.example/image', line, 'db Interrupted']) progress.line(each)
    return progress.failure()
  }
  assert.match(reason('Error response from daemon: toomanyrequests: Data limit exceeded'), /^ An image registry refused a download: too many/)
  assert.match(reason('failed to register layer: write /private: no space left on device'), /^ The disk is full\. [^/]+$/)
  assert.match(reason('Get "https://private.example/v2/": net/http: TLS handshake timeout'), /^ An image registry could not be reached\. [^/]+$/)
  assert.equal(reason('Error private'), '')
})

test('startup diagnosis reports only known service states and numeric exit codes', () => {
  assert.equal(serviceStatus([
    'db|running|healthy|0', 'realtime|restarting||1', 'auth|running|unhealthy|0', 'storage|created||0',
    'custom|exited||2', 'functions|unknown|private|2', 'api-gw|running|private|2',
    'gugu-files|exited||private', 'private output',
  ].join('\n')), 'realtime restarting (exit 1), auth unhealthy, storage created, gugu-files exited')
})

test('failed generators and a competing .env leave the original Compose file intact', t => {
  const stack = directory(t)
  const compose = path.join(stack, 'docker-compose.yml')
  const env = path.join(stack, '.env')
  writeFileSync(compose, 'initial')
  const generate = (_program, _args, _input, cwd) => {
    writeFileSync(path.join(cwd, '.env'), 'complete')
    writeFileSync(path.join(cwd, 'docker-compose.yml'), 'updated')
  }
  assert.throws(() => initializeStack(stack, 'stub', (...args) => {
    generate(...args)
    if (args[1][0].endsWith('add-new-auth-keys.sh')) throw Error('interrupted')
  }, assert.fail), /interrupted/)
  assert.deepEqual(readdirSync(stack), ['docker-compose.yml'])
  assert.equal(readFileSync(compose, 'utf8'), 'initial')

  assert.throws(() => initializeStack(stack, 'stub', generate, () => writeFileSync(env, 'concurrent')), { code: 'EEXIST' })
  assert.equal(readFileSync(env, 'utf8'), 'concurrent')
  assert.equal(readFileSync(compose, 'utf8'), 'initial')
  assert.deepEqual(readdirSync(stack).sort(), ['.env', 'docker-compose.yml'])

  rmSync(env)
  initializeStack(stack, 'stub', generate, value => assert.equal(value, 'complete'))
  assert.equal(readFileSync(env, 'utf8'), 'complete')
  assert.equal(statSync(env).mode & 0o777, 0o600)
  assert.equal(readFileSync(compose, 'utf8'), 'updated')
  assert.deepEqual(readdirSync(stack).sort(), ['.env', 'docker-compose.yml'])
})

test('a failed rollback preserves the original Compose file outside the discarded settings', t => {
  const stack = directory(t)
  const compose = path.join(stack, 'docker-compose.yml')
  const env = path.join(stack, '.env')
  writeFileSync(compose, 'original')
  const rename = fs.renameSync
  const failure = t.mock.method(fs, 'renameSync', (from, to) => {
    if (to === compose && from.endsWith('.original-compose.yml')) throw Error('cannot restore')
    return rename(from, to)
  })
  syncBuiltinESMExports()
  t.after(() => {
    failure.mock.restore()
    syncBuiltinESMExports()
  })
  const generate = (_cmd, _args, _input, cwd) => {
    writeFileSync(path.join(cwd, 'docker-compose.yml'), 'changed')
    writeFileSync(path.join(cwd, '.env.old'), 'unpublished')
  }
  assert.throws(() => initializeStack(stack, 'unpublished', generate, () => writeFileSync(env, 'existing')), error => {
    const [backup] = readdirSync(stack).filter(name => name.endsWith('.original-compose.yml'))
    assert.ok(backup && error.message.includes(backup))
    assert.equal(readFileSync(path.join(stack, backup), 'utf8'), 'original')
    assert.equal(readFileSync(env, 'utf8'), 'existing')
    assert.deepEqual(readdirSync(stack).sort(), ['.env', backup, 'docker-compose.yml'].sort())
    return true
  })
})
