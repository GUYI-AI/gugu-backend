// Cold backup of a Linux installation: the stack directory and the database's key volume, in one archive. The services are
// stopped while it is made. docs/self-hosting-linux.md, "Back up" and "Restore".
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, statfsSync, statSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs, parseEnv } from 'node:util'
import { offlinePackage } from './offline-package.mjs'
import { command, interruptible, outliveTerminal, tar, toolImage } from './setup-session.mjs'

const { values } = parseArgs({ options: { 'stack-dir': { type: 'string' }, to: { type: 'string' } } })
if (!values['stack-dir'] || !values.to) throw Error('Usage: pnpm run backup:linux --stack-dir <stack> --to <directory outside the stack>')
const stack = path.resolve(values['stack-dir']), to = path.resolve(values.to)
if (!existsSync(path.join(stack, 'docker-compose.gugu.yml'))) throw Error('No Gugu installation in ' + stack)
if (to === stack || to.startsWith(stack + path.sep)) throw Error('Keep backups outside the stack directory')
for (const name of ['volumes', 'volumes/db', 'volumes/db/data', 'volumes/storage']) {
  // An archive holds a link, not what it leads to.
  if (!lstatSync(path.join(stack, name)).isDirectory()) throw Error(`${path.join(stack, name)} is not a directory, so a backup would miss its data. Mount the other disk there (mount --bind) instead of linking to it.`)
}
const image = toolImage(readFileSync(path.join(stack, 'docker-compose.yml'), 'utf8'))
if (!image) throw Error('The stack has no supported functions image')
mkdirSync(to, { recursive: true, mode: 0o700 })
const docker = (...args) => command('docker', args, { cwd: stack })
const compose = (...args) => docker('compose', '--env-file', '.env', '-f', 'docker-compose.yml', '-f', 'docker-compose.gugu.yml', ...args)
await offlinePackage(fileURLToPath(new URL('../', import.meta.url)))?.load(docker, [image])
const { volumes } = JSON.parse(await compose('config', '--format', 'json'))
const at = new Date(), name = 'gugu-' + at.toISOString().slice(0, 19).replace(/[-:]/g, '') + '.tar.gz'
const file = path.join(to, name), part = file + '.part', container = 'gugu-backup-' + process.pid
// The database's files belong to its own user, so a container that may read them all does the work.
const inside = (script, ...mounts) => docker('run', '--rm', '--name', container, '--network', 'none', '--user', '0', '--entrypoint', 'bash',
  '-v', stack + ':/backup/stack:ro', '-v', volumes['db-config'].name + ':/backup/db-config:ro', ...mounts, image, '-o', 'pipefail', '-ec', script)
const needed = Number((await inside("(du -sk /backup/stack /backup/db-config 2>/dev/null || true) | awk '{ sum += $1 } END { print sum }'")).trim()) * 1024
const { bavail, bsize } = statfsSync(to), free = bavail * bsize
if (!(needed < free)) throw Error(`The server holds ${Math.ceil(needed / 2 ** 20)} MB and ${to} has ${Math.floor(free / 2 ** 20)} MB free. Choose a directory on a larger disk.`)
// While the server still runs: a directory this user may not write to would only show after the archive is made.
writeFileSync(part, '', { flag: 'wx' })
rmSync(part)
const running = (await compose('ps', '--services', '--status', 'running')).split('\n').filter(Boolean)

outliveTerminal()
const session = interruptible(() => { docker('rm', '-f', container).catch(() => {}) })
console.log('Stopping the services.')
try {
  const others = running.filter(service => service !== 'db')
  if (others.length) await compose('stop', ...others)
  // A database killed before it has finished writing needs a recovery at its next start.
  await compose('stop', '-t', '120', 'db')
  session.check()
  console.log('Writing the backup.')
  await inside(`umask 077; ${tar} -C /backup -czf /to/${name}.part stack db-config
    tar -tzf /to/${name}.part | grep -Fx stack/volumes/db/data/PG_VERSION >/dev/null || { echo 'The archive has no database' >&2; exit 1; }
    chown ${process.getuid()}:${process.getgid()} /to/${name}.part`, '-v', to + ':/to')
  session.check()
  renameSync(part, file)
} finally {
  // First, so that the database does not start on a full disk. Whatever happens here, the services start.
  try { rmSync(part, { force: true }) } catch (error) { console.error('Remove ' + part + ' yourself: ' + error.message) }
  if (running.length) {
    console.log('Starting the services again.')
    await compose('start', ...running)
  }
}
const record = path.join(stack, '.gugu-backup.json')
writeFileSync(record, JSON.stringify({ at: at.toISOString(), file, bytes: statSync(file).size }) + '\n', { mode: 0o600 })
chmodSync(record, 0o600)
console.log('Backup: ' + file + '\nIt holds every key and message of this server. Keep it private, and keep a copy on another machine.')
const { OSS_BUCKET } = parseEnv(readFileSync(path.join(stack, '.env'), 'utf8'))
if (OSS_BUCKET) console.log('Attached files are NOT in it: they are in the OSS bucket ' + OSS_BUCKET + '. Protect them there.')
