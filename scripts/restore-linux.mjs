// Puts a backup made by scripts/backup-linux.mjs into a new stack directory. It starts nothing: setup does that next.
// docs/self-hosting-linux.md, "Restore".
import { chmodSync, existsSync, mkdirSync, renameSync, rmdirSync, statSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs, parseEnv } from 'node:util'
import { offlinePackage } from './offline-package.mjs'
import { command, interruptible, outliveTerminal, tar, toolImage } from './setup-session.mjs'

const { values } = parseArgs({ options: { 'stack-dir': { type: 'string' }, from: { type: 'string' } } })
if (!values['stack-dir'] || !values.from) throw Error('Usage: pnpm run restore:linux --from <backup file> --stack-dir <new directory>')
const stack = path.resolve(values['stack-dir']), file = path.resolve(values.from), partial = stack + '.partial'
for (const directory of [stack, partial]) if (existsSync(directory)) throw Error('Restore into a new directory. ' + directory + ' exists.')
const docker = (...args) => command('docker', args)
const member = name => command('tar', ['-xzOf', file, 'stack/' + name])
const project = parseEnv(await member('.env')).COMPOSE_PROJECT_NAME
if (!project) throw Error('The backup names no COMPOSE_PROJECT_NAME')
const image = toolImage(await member('docker-compose.yml'))
if (!image) throw Error('The backup has no supported functions image')
const volume = project + '_db-config'
if ((await docker('volume', 'ls', '-q')).split('\n').includes(volume) ||
  (await docker('ps', '-aq', '--filter', 'label=com.docker.compose.project=' + project)).trim()) {
  throw Error(`This machine already has containers or a volume of ${project}. Restore on another machine, or remove that installation first.`)
}
await offlinePackage(fileURLToPath(new URL('../', import.meta.url)))?.load(docker, [image])
const container = 'gugu-restore-' + process.pid
const inside = (script, ...mounts) => docker('run', '--rm', '--name', container, '--network', 'none', '--user', '0', '--entrypoint', 'bash',
  '-v', partial + ':/backup/stack', ...mounts, image, '-ec', script)
outliveTerminal()
const session = interruptible(() => { docker('rm', '-f', container).catch(() => {}) })
mkdirSync(partial, { mode: 0o700 })
let created = false
try {
  await docker('volume', 'create', '--label', 'com.docker.compose.project=' + project, '--label', 'com.docker.compose.volume=db-config', volume)
  created = true
  session.check()
  console.log('Restoring the files.')
  // Each service's files keep their owner. Those of the user who made the backup go to the user who restores it.
  await inside(`${tar} -xpzf /backup.tar.gz -C /backup
    test -s /backup/stack/volumes/db/data/PG_VERSION || { echo 'The backup has no database' >&2; exit 1; }
    was=$(stat -c %u /backup/stack); now=${process.getuid()}
    if [ "$was" != "$now" ]; then
      if [ "$was" = 0 ]; then echo 'The backup was made by root. Restore it as root.' >&2; exit 1; fi
      if [ "$now" = 0 ]; then echo 'The backup was not made by root. Restore it as an ordinary user.' >&2; exit 1; fi
      find /backup/stack -path /backup/stack/volumes/db/data -prune -o -path /backup/stack/volumes/storage -prune -o -uid "$was" -exec chown -h "$now:${process.getgid()}" {} +
    fi`, '-v', volume + ':/backup/db-config', '-v', file + ':/backup.tar.gz:ro')
  session.check()
  const record = path.join(partial, '.gugu-backup.json')
  // This file is what the new directory holds, so setup needs no other backup of it.
  writeFileSync(record, JSON.stringify({ at: new Date().toISOString(), file, bytes: statSync(file).size }) + '\n', { mode: 0o600 })
  chmodSync(record, 0o600)
  renameSync(partial, stack)
} catch (error) {
  // Only what this run made: both were absent above.
  try {
    await inside('find /backup/stack -mindepth 1 -delete')
    rmdirSync(partial)
    if (created) await docker('volume', 'rm', volume)
    console.error('Nothing was restored, and nothing is left of this attempt.')
  } catch {
    console.error(`Nothing was restored. Remove ${partial} and the Docker volume ${volume} before the next attempt.`)
  }
  throw error
}
console.log('Restored to ' + stack + '. Now run setup:linux on it, with the options the server was installed with.')
