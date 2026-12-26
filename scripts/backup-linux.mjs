// Cold backup of a Linux installation: the stack directory and the database's key volume, in one archive. The services are
// stopped while it is made. docs/self-hosting-linux.md, "Back up" and "Restore".
import { execFileSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, statSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { parseArgs } from 'node:util'

const { values } = parseArgs({ options: { 'stack-dir': { type: 'string' }, to: { type: 'string' } } })
if (!values['stack-dir'] || !values.to) throw Error('Usage: pnpm run backup:linux --stack-dir <stack> --to <directory outside the stack>')
const stack = path.resolve(values['stack-dir']), to = path.resolve(values.to)
if (!existsSync(path.join(stack, 'docker-compose.gugu.yml'))) throw Error('No Gugu installation in ' + stack)
if (to === stack || to.startsWith(stack + path.sep)) throw Error('Keep backups outside the stack directory')
mkdirSync(to, { recursive: true, mode: 0o700 })
const docker = (...args) => execFileSync('docker', args, { cwd: stack, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'], maxBuffer: 16 * 1024 * 1024 })
const compose = (...args) => docker('compose', '--env-file', '.env', '-f', 'docker-compose.yml', '-f', 'docker-compose.gugu.yml', ...args)
const { services, volumes } = JSON.parse(compose('config', '--format', 'json'))
const at = new Date(), name = 'gugu-' + at.toISOString().slice(0, 19).replace(/[-:]/g, '') + '.tar.gz'
const running = compose('ps', '--services', '--status', 'running').split('\n').filter(Boolean)
console.log('Stopping the services.')
try {
  compose('stop')
  console.log('Writing the backup.')
  // The database's files belong to its own user, so the archive is made by a container that may read them all.
  docker('run', '--rm', '--network', 'none', '--user', '0', '--entrypoint', 'sh',
    '-v', stack + ':/backup/stack:ro', '-v', volumes['db-config'].name + ':/backup/db-config:ro', '-v', to + ':/to',
    services.db.image, '-ec', `umask 077; tar --numeric-owner -C /backup -czf /to/${name}.part stack db-config; tar -tzf /to/${name}.part >/dev/null; chown ${process.getuid()}:${process.getgid()} /to/${name}.part; mv /to/${name}.part /to/${name}`)
} finally {
  if (running.length) {
    console.log('Starting the services again.')
    compose('start', ...running)
  }
}
const file = path.join(to, name), record = path.join(stack, '.gugu-backup.json')
writeFileSync(record, JSON.stringify({ at: at.toISOString(), file, bytes: statSync(file).size }) + '\n', { mode: 0o600 })
chmodSync(record, 0o600)
console.log('Backup: ' + file + '\nIt holds every key and message of this server. Keep it private, and keep a copy on another machine.')
