// Puts a backup made by scripts/backup-linux.mjs into a new stack directory. It starts nothing: setup does that next.
// docs/self-hosting-linux.md, "Restore".
import { execFileSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { parseArgs, parseEnv } from 'node:util'

const { values } = parseArgs({ options: { 'stack-dir': { type: 'string' }, from: { type: 'string' } } })
if (!values['stack-dir'] || !values.from) throw Error('Usage: pnpm run restore:linux --from <backup file> --stack-dir <new directory>')
const stack = path.resolve(values['stack-dir']), file = path.resolve(values.from)
if (existsSync(stack)) throw Error('Restore into a new directory. ' + stack + ' exists.')
const run = (program, ...args) => execFileSync(program, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'], maxBuffer: 16 * 1024 * 1024 })
const member = name => run('tar', '-xzOf', file, 'stack/' + name)
const project = parseEnv(member('.env')).COMPOSE_PROJECT_NAME
if (!project) throw Error('The backup names no COMPOSE_PROJECT_NAME')
const image = member('docker-compose.yml').match(/^\s+image: (supabase\/postgres:\S+)$/m)?.[1]
if (!image) throw Error('The backup has no supported Postgres image')
const volume = project + '_db-config'
if (run('docker', 'volume', 'ls', '-q').split('\n').includes(volume) ||
  run('docker', 'ps', '-aq', '--filter', 'label=com.docker.compose.project=' + project).trim()) {
  throw Error(`This machine already has containers or a volume of ${project}. Restore on another machine, or remove that installation first.`)
}
mkdirSync(stack, { mode: 0o700 })
run('docker', 'volume', 'create', '--label', 'com.docker.compose.project=' + project, '--label', 'com.docker.compose.volume=db-config', volume)
console.log('Restoring the files.')
// Each service's files keep their owner. Those of the user who made the backup go to the user who restores it.
run('docker', 'run', '--rm', '--network', 'none', '--user', '0', '--entrypoint', 'bash',
  '-v', stack + ':/backup/stack', '-v', volume + ':/backup/db-config', '-v', file + ':/backup.tar.gz:ro', image, '-ec',
  `tar --numeric-owner -xpzf /backup.tar.gz -C /backup
   was=$(stat -c %u /backup/stack); now=${process.getuid()}
   if [ "$was" != "$now" ]; then
     if [ "$was" = 0 ]; then echo 'The backup was made by root. Restore it as root.' >&2; exit 1; fi
     find /backup/stack -path /backup/stack/volumes/db/data -prune -o -path /backup/stack/volumes/storage -prune -o -uid "$was" -exec chown -h "$now:${process.getgid()}" {} +
   fi`)
const record = path.join(stack, '.gugu-backup.json')
// This file is what the new directory holds, so setup needs no other backup of it.
writeFileSync(record, JSON.stringify({ at: new Date().toISOString(), file, bytes: statSync(file).size }) + '\n', { mode: 0o600 })
chmodSync(record, 0o600)
if (!existsSync(path.join(stack, 'volumes/db/data')) || !readFileSync(path.join(stack, '.env')).length) throw Error('The backup is incomplete')
console.log('Restored to ' + stack + '. Now run setup:linux on it, with the options the server was installed with.')
