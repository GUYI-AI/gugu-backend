import { accessSync, chmodSync, constants, copyFileSync, existsSync, linkSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import path from 'node:path'

// A missing PG_VERSION can mean a partial restore or a directory owned by Postgres.
function canInitializeWithoutSettings(data) {
  try {
    const dir = lstatSync(data, { throwIfNoEntry: false })
    if (!dir) return true
    if (!dir.isDirectory()) return false
    accessSync(data, constants.R_OK | constants.X_OK)
    return readdirSync(data).length === 0
  } catch {
    return false
  }
}

// Only validate the operator's Docker template. Never overlay an existing installation.
export function prepareStack(stack) {
  const dir = lstatSync(stack, { throwIfNoEntry: false })
  if (dir && !dir.isDirectory()) throw Error('Expected a directory for --stack-dir')
  const entries = dir ? readdirSync(stack) : []
  if (!entries.length) throw Error('Missing Supabase Docker template. Follow "First installation" in docs/self-hosting-linux.md, or point --stack-dir at your existing stack.')
  if (entries.includes('.gugu-init') || entries.includes('.gugu-init.original-compose.yml')) {
    throw Error('Found .gugu-init or its Compose backup. Check for an active installer and keep the original settings. Follow "Interrupted setup" in docs/self-hosting-linux.md before retrying.')
  }
  const required = ['docker-compose.yml', '.env.example', 'volumes/api/envoy/lds.template.yaml', 'volumes/api/envoy/cds.yaml',
    'volumes/api/envoy/envoy.yaml', 'volumes/api/envoy/docker-entrypoint.sh', 'volumes/realtime/docker-entrypoint.sh']
  const data = path.join(stack, 'volumes/db/data')
  if (!existsSync(path.join(stack, '.env'))) {
    if (['docker-compose.gugu.yml', 'volumes/gugu-files/private'].some(f => existsSync(path.join(stack, f)))) {
      throw Error('Existing stack has no .env. Restore its original configuration before rerunning setup.')
    }
    if (!canInitializeWithoutSettings(data)) {
      throw Error('Missing .env and cannot confirm volumes/db/data is absent or empty. Restore the original .env before retrying. For a new installation use a separate stack directory.')
    }
    required.push('utils/generate-keys.sh', 'utils/add-new-auth-keys.sh')
  }
  const initialized = existsSync(path.join(data, 'PG_VERSION'))
  for (const sql of ['realtime', 'webhooks', 'roles', 'jwt', '_supabase', 'logs', 'pooler']) required.push('volumes/db/' + sql + '.sql')
  for (const name of required) {
    const stat = lstatSync(path.join(stack, name), { throwIfNoEntry: false })
    if (!stat?.isFile()) throw Error('Missing stack file ' + name + '. Restore it from the matching Docker template without replacing .env or data.')
    if (name.startsWith('volumes/') && (!initialized || !name.endsWith('.sql')) && !(stat.mode & 0o004)) {
      throw Error('Container cannot read ' + name + '. Restore the public template file with its original permissions. Keep .env and data private.')
    }
  }
}

// Both upstream scripts rewrite .env in place. The second also enables auth settings
// in docker-compose.yml. Only a complete .env may signal a finished first setup.
export function initializeStack(stack, config, run, validate) {
  const temp = path.join(stack, '.gugu-init')
  mkdirSync(temp, { mode: 0o700 })
  const staged = path.join(temp, '.env')
  const original = path.join(stack, 'docker-compose.yml')
  const compose = path.join(temp, 'docker-compose.yml')
  try {
    copyFileSync(original, compose)
    writeFileSync(staged, config, { flag: 'wx', mode: 0o600 })
    for (const script of ['generate-keys', 'add-new-auth-keys']) {
      run('sh', ['../utils/' + script + '.sh', '--update-env'], undefined, temp)
    }
    validate(readFileSync(staged, 'utf8'))
    chmodSync(staged, 0o600)
    publishSettings(original, compose, staged, path.join(stack, '.env'), temp + '.original-compose.yml')
  } finally {
    rmSync(temp, { recursive: true, force: true })
  }
}

// The backup must outlive the private staging directory when a rollback fails.
function publishSettings(original, compose, staged, envFile, backup) {
  linkSync(original, backup)
  try {
    renameSync(compose, original)
  } catch (error) {
    unlinkSync(backup)
    throw error
  }
  try {
    linkSync(staged, envFile)
  } catch (error) {
    try {
      renameSync(backup, original)
    } catch {
      throw Error('Failed to publish .env and restore docker-compose.yml. Restore the original from ' +
        path.basename(backup) + ' in the stack directory before rerunning setup.')
    }
    throw error
  }
  unlinkSync(backup)
}

/** Receives the sign-in mail of every server until its operator sets a mail server. */
export const inboxImage = 'ghcr.io/axllent/mailpit:v1.22.3'

/** Runs the services of an extension. The same Node release as the document service is built on. */
export const serviceImage = 'node:24.24.0-bookworm-slim'

export function checkPort(port, option) {
  return new Promise((resolve, reject) => {
    const server = createServer()
    server.once('error', () => reject(Error('Port ' + port + ' is unavailable on loopback. Choose a free port with ' + option + '.')))
    server.listen(port, '127.0.0.1', () => server.close(resolve))
  })
}

// Never pass through user-defined service names, image names, container logs or Docker errors.
const services = new Set(['db', 'auth', 'realtime', 'storage', 'imgproxy', 'gugu-templates', 'gugu-inbox', 'gugu-files', 'gugu-pages', 'rest', 'functions', 'api-gw'])
export function serviceStatus(output, extensionServices = []) {
  const statuses = []
  for (const line of output.split('\n')) {
    const [service, state, health, code] = line.split('|')
    if (!services.has(service) && !extensionServices.includes(service) || !/^(created|exited|dead|restarting|running|paused|removing)$/.test(state)) continue
    if (state === 'running' && health !== 'unhealthy' && health !== 'starting') continue
    const status = state === 'running' ? health : state
    statuses.push(service + ' ' + status + (/^\d{1,3}$/.test(code) && code !== '0' ? ' (exit ' + code + ')' : ''))
  }
  return statuses.join(', ')
}

// Docker's own message is not repeated: it can name a private registry.
const pullFailures = [
  [/toomanyrequests|too many requests|rate limit/i, 'An image registry refused a download: too many anonymous downloads from this network address. Wait a while and rerun setup; images already downloaded are kept.'],
  [/no space left on device/i, 'The disk is full. Free some space and rerun setup.'],
  [/TLS handshake timeout|i\/o timeout|connection reset by peer|Client\.Timeout exceeded|no such host/i, 'An image registry could not be reached. Check the network and rerun setup; images already downloaded are kept.'],
]

// Compose reports pulls by service or image. Only print our known service names.
export function imageProgress(config, log = console.log, extensionServices = []) {
  const known = new Set([...services, ...extensionServices])
  const byImage = new Map()
  for (const name of known) {
    const image = config[name]?.image
    if (image) byImage.set(image, name)
  }
  const pending = new Set()
  let failure = ''
  const done = new Set()
  // Each up call pulls only the images Compose needs. Never count skipped cache hits.
  const count = () => `Completed pulls: ${done.size}/${done.size + pending.size}.`
  return {
    line(line) {
      failure = pullFailures.find(([pattern]) => pattern.test(line))?.[1] ?? failure
      const match = /^(Image )?(\S+) (Pulling|Pulled)$/.exec(line.trim())
      if (!match) return
      const name = match[1] ? byImage.get(match[2]) : match[2]
      if (!known.has(name) || done.has(name)) return
      if (match[3] === 'Pulling') {
        if (pending.has(name)) return
        pending.add(name)
        log(`Pulling image for ${name}.`)
      } else {
        pending.delete(name)
        done.add(name)
        log(`Pulled image for ${name}. ${count()}`)
      }
    },
    /** Why an image could not be downloaded, in our words, or ''. */
    failure: () => failure && ' ' + failure,
    waiting(seconds, phase) {
      if (pending.size) log(`Still pulling images for ${[...pending].join(', ')} (${seconds}s in this step). ${count()}`)
      else log(`Still starting ${phase} (${seconds}s in this step).`)
    },
  }
}
