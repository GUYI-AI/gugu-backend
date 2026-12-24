import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import net from 'node:net'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../', import.meta.url))
const project = 'gugucommunitytest' + createHash('sha256').update(root).digest('hex').slice(0, 10)
const network = project + '-loopback'
const directory = path.join(root, '.local/test-db')
const marker = path.join(directory, 'owner.json')
const cli = path.join(root, 'node_modules/.bin/supabase')
const action = process.argv[2]
if (!['start', 'stop'].includes(action)) throw new Error('Usage: node scripts/test-db.mjs start|stop')

if (action === 'stop') {
  if (!existsSync(marker)) { console.log('No test database owned by this checkout.'); process.exit(0) }
  const owner = JSON.parse(readFileSync(marker, 'utf8'))
  if (owner.root !== root || owner.project !== project) throw new Error('Test database ownership differs; refusing to stop it')
  // `supabase stop` prunes, and Docker runs one prune per daemon at a time whatever the filter, so two checkouts stopping
  // together on one daemon fail. Remove exactly what `stop --no-backup` removes, by this project's label; images are never touched.
  const owned = (...list) => execFileSync('docker', [...list, '--quiet', '--filter', 'label=com.supabase.cli.project=' + project], { encoding: 'utf8' }).split('\n').filter(Boolean)
  const containers = owned('ps', '--all')
  if (containers.length) {
    execFileSync('docker', ['stop', ...containers], { stdio: 'inherit' })
    execFileSync('docker', ['rm', ...containers], { stdio: 'inherit' })
  }
  const volumes = owned('volume', 'ls')
  if (volumes.length) execFileSync('docker', ['volume', 'rm', ...volumes], { stdio: 'inherit' })
  const networks = owned('network', 'ls')
  if (networks.length) execFileSync('docker', ['network', 'rm', ...networks], { stdio: 'inherit' })
  // A runner whose Docker state was reset keeps owner.json but no network: that fixture is already stopped.
  if (execFileSync('docker', ['network', 'ls', '--format', '{{.Name}}'], { encoding: 'utf8' }).split('\n').includes(network)) {
    const metadata = JSON.parse(execFileSync('docker', ['network', 'inspect', network], { encoding: 'utf8' }))[0]
    if (metadata.Labels?.['org.gugu.test-checkout'] !== project) throw new Error('Network ownership differs; refusing cleanup')
    execFileSync('docker', ['network', 'rm', network], { stdio: 'inherit' })
  }
  rmSync(directory, { recursive: true })
} else {
  if (existsSync(directory)) throw new Error('Test directory already exists; stop this checkout\'s fixture first')
  const port = Number(process.env.GUGU_TEST_DB_PORT || '54322')
  const emailOtp = process.env.GUGU_TEST_EMAIL_OTP === '1'
  if (!Number.isInteger(port) || port < 1026 || port > 65535) throw new Error('Invalid GUGU_TEST_DB_PORT')
  const existing = execFileSync('docker', ['ps', '-a', '--filter', 'name=^supabase_db_' + project + '$', '--format', '{{.ID}}'], { encoding: 'utf8' }).trim()
  if (existing) throw new Error('A container already uses this fixture identity; refusing to adopt it')
  for (const taken of [port - 2, port - 1, port, ...emailOtp ? [port + 1, port + 2, port + 3] : []]) {
    await new Promise((resolve, reject) => {
      const server = net.createServer()
      server.once('error', () => reject(new Error(`Test fixture port ${taken} is already occupied; choose another GUGU_TEST_DB_PORT`)))
      server.listen(taken, '127.0.0.1', () => server.close(resolve))
    })
  }
  mkdirSync(path.join(directory, 'supabase/migrations'), { recursive: true })
  writeFileSync(marker, JSON.stringify({ root, project, port }) + '\n', { mode: 0o600, flag: 'wx' })
  if (emailOtp) {
    mkdirSync(path.join(directory, 'supabase/templates'), { recursive: true })
    writeFileSync(path.join(directory, 'supabase/templates/otp.html'), '<p>Code: {{ .Token }}</p>\n')
  }
  execFileSync('docker', ['network', 'create', '--label', 'org.gugu.test-checkout=' + project,
    '--opt', 'com.docker.network.bridge.host_binding_ipv4=127.0.0.1', network], { stdio: 'inherit' })
  writeFileSync(path.join(directory, 'supabase/config.toml'), `project_id = "${project}"
[api]
enabled = true
port = ${port - 1}
schemas = ["public", "graphql_public"]
[db]
port = ${port}
shadow_port = ${port - 2}
major_version = 17
[db.seed]
enabled = false
[studio]
enabled = false
[analytics]
enabled = false
[auth]
enabled = true
${emailOtp ? `[auth.email.template.magic_link]
subject = "Local deletion verification"
content_path = "./supabase/templates/otp.html"
` : ''}
[storage]
enabled = true
[realtime]
enabled = true
[inbucket]
enabled = ${emailOtp}
${emailOtp ? `port = ${port + 1}
smtp_port = ${port + 2}
pop3_port = ${port + 3}` : ''}
`)
  // Storage and Realtime initialize their real platform schemas before the Gugu baseline.
  const excluded = ['analytics', 'edge-runtime', 'functions', 'imgproxy', 'meta', 'studio', 'vector', ...emailOtp ? [] : ['inbucket']]
  // @@@storage-health-wait - the CLI waits a fixed 30 s for container health (cli-go internal/start/start.go
  // serviceTimeout; [db] health_timeout covers only the database). A cold storage container needs about 20 s plus
  // one 10 s health interval, so the CLI could give up just before it turned healthy and tear the whole stack down.
  // --ignore-health-check keeps the containers; the wait below finishes the same health check with more room.
  execFileSync(cli, ['start', '--workdir', directory, '--network-id', network, '--exclude', excluded.join(','), '--ignore-health-check'], { stdio: 'inherit' })
  const containers = execFileSync('docker', ['ps', '-a', '--filter', 'label=com.supabase.cli.project=' + project, '--format', '{{.Names}}'], { encoding: 'utf8' }).trim().split('\n')
  let pending = containers
  for (const deadline = Date.now() + 180_000; pending.length > 0; await new Promise((resolve) => setTimeout(resolve, 1000))) {
    const states = execFileSync('docker', ['inspect', '--format', '{{json .State}}', ...pending], { encoding: 'utf8' }).trim().split('\n').map((line) => JSON.parse(line))
    pending = pending.filter((_, index) => !states[index].Running || (states[index].Health && states[index].Health.Status !== 'healthy'))
    if (pending.length > 0 && Date.now() > deadline) {
      for (const name of pending) execFileSync('docker', ['logs', '--tail', '50', name], { stdio: 'inherit' })
      throw new Error(`Fixture containers not healthy after 180 s: ${pending.join(', ')}; run node scripts/test-db.mjs stop before retrying`)
    }
  }
  const binding = execFileSync('docker', ['port', 'supabase_db_' + project, '5432/tcp'], { encoding: 'utf8' }).trim()
  if (binding !== '127.0.0.1:' + port) throw new Error('Fixture database is not bound exclusively to loopback; stop this fixture before continuing')
  const apiBinding = execFileSync('docker', ['port', 'supabase_kong_' + project, '8000/tcp'], { encoding: 'utf8' }).trim()
  if (apiBinding !== '127.0.0.1:' + (port - 1)) throw new Error('Fixture API is not bound exclusively to loopback; stop this fixture before continuing')
  // @@@no-autovacuum - an autovacuum of a table a rollback has just granted on waits for that transaction, and the
  // rollback's next lock on the table waits for the vacuum: a 40P01 at random. The fixture starts no vacuum of its own;
  // test-integration.mjs vacuums between its groups (@@@vacuum-between-groups) and a test that needs one runs it.
  const db = 'supabase_db_' + project
  const psql = (role, sql) => execFileSync('docker', ['exec', db, 'psql', '-U', role, '-d', 'postgres', '-v', 'ON_ERROR_STOP=1', '-Atq',
    '-c', sql], { encoding: 'utf8' }).trim()
  psql('supabase_admin', 'ALTER SYSTEM SET autovacuum = off')
  psql('supabase_admin', 'SELECT pg_reload_conf()')
  for (let waited = 0; psql('postgres', 'SHOW autovacuum') !== 'off'; waited += 100) {
    if (waited >= 10_000) throw new Error('Autovacuum still on 10 s after the reload; stop this fixture before continuing')
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  console.log(`Fixture ready: set GUGU_INSTALL_TEST_DATABASE_URL and GUGU_INTEGRATION_DATABASE_URL to postgresql://postgres:postgres@127.0.0.1:${port}/postgres?sslmode=disable`)
}
