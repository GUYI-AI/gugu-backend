// Run from a backend checkout, with a dedicated directory for the Supabase Docker stack.
import { execFileSync, spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { appendFileSync, chmodSync, cpSync, existsSync, lstatSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { parseArgs, parseEnv } from 'node:util'
import pg from 'pg'
import { checkPort, imageProgress, inboxImage, initializeStack, prepareStack, serviceImage, serviceStatus } from './setup-linux-stack.mjs'
import { prepareFiles, configureFiles, declareCapabilities, declareClientVersion, offerFiles } from './setup-files.mjs'
import { backupMissing, loadExtension, serviceImageName } from './setup-extension.mjs'
import { prepareStudio, studioNames } from './setup-studio.mjs'
import { offlinePackage, sourceCommit } from './offline-package.mjs'
import { outliveTerminal } from './setup-session.mjs'
import { authAuditIndexPresent } from './foundation.mjs'
import { attachmentStorageConfig, OSS_ENV, StorageConfigError } from '../supabase/functions/_shared/attachment-storage-config.ts'
import { apiSchemas, checkClientDir, configureAttachments, exposeSchemas, printConnection, schemaPlaceholder, signInMail, signInSubject, writeClientConfig } from './setup-common.mjs'

const root = fileURLToPath(new URL('../', import.meta.url))
const { values } = parseArgs({ options: {
  'source-dir': { type: 'string' }, 'stack-dir': { type: 'string' }, 'client-dir': { type: 'string' },
  'api-port': { type: 'string' }, 'inbox-port': { type: 'string' }, extension: { type: 'string' },
} })
if (!values['stack-dir']) throw new Error('Supply --stack-dir pointing to the prepared Supabase Docker directory. See docs/self-hosting-linux.md.')
const stack = path.resolve(values['stack-dir'])
const source = path.resolve(values['source-dir'] || root)
const community = await import(pathToFileURL(path.join(source, 'scripts/foundation.mjs')))
const { installFoundation, installReleases } = community
const extension = await loadExtension(values.extension, source)
const added = extension?.services ?? []
const addedNames = added.map(service => service.name)
// Deploy the functions the installed source declares: an older source has none added since. A declared one
// without its folder fails the copy below.
const edgeFunctions = [...readFileSync(path.join(source, 'supabase/config.toml'), 'utf8').matchAll(/^\[functions\.([\w-]+)\]/gm)].map(match => match[1])
if (!edgeFunctions.length) throw new Error('The source declares no functions in supabase/config.toml')
const clientDir = values['client-dir'] && path.resolve(values['client-dir'])
checkClientDir(clientDir)
const envFile = path.join(stack, '.env')
const composeFile = path.join(stack, 'docker-compose.gugu.yml')
const read = file => readFileSync(file, 'utf8')
const env = Object.fromEntries(['HOME', 'PATH', 'DOCKER_CONFIG', 'XDG_RUNTIME_DIR', 'DOCKER_HOST'].filter(key => process.env[key]).map(key => [key, process.env[key]]))
if (env.DOCKER_HOST && !env.DOCKER_HOST.startsWith('unix://')) throw new Error('Use the local Docker engine')
// Set while the services are stopped. From then on a closed terminal does not end the installation or the commands it runs.
let paused = false
let starting
function run(program, args, input, cwd = stack) {
  try {
    return execFileSync(...paused ? ['setsid', ['-w', program, ...args]] : [program, args], { cwd, encoding: 'utf8', env, input, stdio: ['pipe', 'pipe', 'pipe'], maxBuffer: 16 * 1024 * 1024 })
  } catch (error) {
    // Docker interpolation and the upstream key utilities can include private values in their output.
    const step = args[0] === 'compose' ? 'compose ' + args[composeArgs.length] : args[0]
    throw new Error(`${program} ${step} failed (${error.code ?? error.status}). Command output withheld.`)
  }
}
const composeArgs = ['compose', '--env-file', '.env', '-f', 'docker-compose.yml', '-f', 'docker-compose.gugu.yml']
const compose = (...args) => run('docker', [...composeArgs, ...args])
function port(value) {
  if (!/^\d+$/.test(value) || Number(value) < 1024 || Number(value) > 65535) throw new Error('Port must be between 1024 and 65535')
  return Number(value)
}
prepareStack(stack)
const upstream = read(path.join(stack, 'docker-compose.yml'))
if (!upstream.includes('  api-gw:') || !upstream.includes('supabase/postgres:17.')) throw new Error('Use the supported Supabase Docker bundle with api-gw and Postgres 17')
if (extension?.closedSignUp && !/GOTRUE_DISABLE_SIGNUP\s*[:=]\s*["']?\$\{DISABLE_SIGNUP\b/.test(upstream)) {
  throw new Error('Nothing was changed. docker-compose.yml does not pass DISABLE_SIGNUP to the sign-in service, so sign-up could not be closed. Use the supported Supabase Docker bundle.')
}
const example = read(path.join(stack, '.env.example'))
const sample = parseEnv(example)
function validateSettings(text) {
  const settings = parseEnv(text)
  for (const key of ['POSTGRES_PASSWORD', 'JWT_SECRET', 'ANON_KEY', 'SERVICE_ROLE_KEY']) {
    if (!settings[key] || settings[key] === sample[key]) throw new Error('Initialize the stack with unique keys before installing Gugu')
  }
  // The template's values are public. An installation keeps its own secrets, so refuse instead of replacing them.
  // The commands of the template's own generate-keys.sh: services refuse to start with some other lengths.
  const generate = {
    S3_PROTOCOL_ACCESS_KEY_ID: 'openssl rand -hex 16', S3_PROTOCOL_ACCESS_KEY_SECRET: 'openssl rand -hex 32',
    DASHBOARD_PASSWORD: 'openssl rand -hex 16', SECRET_KEY_BASE: 'openssl rand -base64 48',
    REALTIME_DB_ENC_KEY: 'openssl rand -hex 8', VAULT_ENC_KEY: 'openssl rand -hex 16', PG_META_CRYPTO_KEY: 'openssl rand -base64 24',
  }
  const unchanged = Object.keys(generate).filter(key => settings[key] && settings[key] === sample[key])
  if (unchanged.length) {
    throw new Error('The stack .env still has the template values for ' + unchanged.join(', ') +
      '. Read "Template secrets" in docs/self-hosting-linux.md, set each key to the output of its command and rerun setup.\n' +
      unchanged.map(key => `  ${key}: ${generate[key]}`).join('\n'))
  }
  return settings
}
if (!existsSync(envFile)) {
  const apiPort = port(values['api-port'] ?? '8000')
  const inboxPort = port(values['inbox-port'] ?? '8025')
  if (apiPort === inboxPort) throw new Error('Use two distinct ports')
  await checkPort(apiPort, '--api-port')
  await checkPort(inboxPort, '--inbox-port')
  console.log('Initializing private stack settings.')
  const publicUrl = 'http://127.0.0.1:' + apiPort
  const defaults = {
    COMPOSE_FILE: 'docker-compose.yml:docker-compose.gugu.yml', COMPOSE_PROJECT_NAME: 'gugu-' + apiPort,
    API_GW_HTTP_PORT: apiPort, GUGU_INBOX_PORT: inboxPort, SUPABASE_PUBLIC_URL: publicUrl,
    API_EXTERNAL_URL: publicUrl + '/auth/v1', SITE_URL: publicUrl,
    SMTP_HOST: 'gugu-inbox', SMTP_PORT: 1025, SMTP_USER: '', SMTP_PASS: '', SMTP_SENDER_NAME: 'Gugu',
    // Phone sign-in needs an SMS provider, so it starts off. Turning it on is the operator's choice.
    ENABLE_PHONE_SIGNUP: 'false', ENABLE_PHONE_AUTOCONFIRM: 'false',
  }
  let config = example
  for (const [key, value] of Object.entries(defaults)) {
    const line = new RegExp('^' + key + '=.*$', 'm')
    config = line.test(config) ? config.replace(line, key + '=' + value) : config + '\n' + key + '=' + value + '\n'
  }
  initializeStack(stack, config, run, text => {
    const keys = validateSettings(text)
    if (!keys.JWT_KEYS || !keys.JWT_JWKS) throw Error('Missing generated Auth settings. Check the Supabase Docker template.')
  })
}
if (!lstatSync(envFile).isFile()) throw new Error('Expected a regular stack .env file')
chmodSync(envFile, 0o600)
const settings = validateSettings(read(envFile))
// Attachments on OSS and CDN: every setting the functions read, or none. They refuse every request of half a configuration.
function storesOnOss() {
  try {
    return attachmentStorageConfig(name => settings[name]).kind === 'oss'
  } catch (error) {
    if (!(error instanceof StorageConfigError)) throw error
    throw new Error('No service was changed. The stack .env needs every OSS and CDN setting, or none of them. Missing or invalid: ' +
      error.missing.join(', ') + '. See "Keep files on OSS and CDN" in docs/self-hosting-linux.md.')
  }
}
const oss = storesOnOss()
const inbox = settings.SMTP_HOST === 'gugu-inbox'
const schemas = [...(settings.PGRST_DB_SCHEMAS || 'public,graphql_public').split(',').map(s => s.trim()).filter(Boolean), ...apiSchemas]
// The upgrade test also bootstraps historical releases that predate the file service API.
const documents = existsSync(path.join(source, 'supabase/migrations/20261220250000_files_api.sql'))
// An older source has nowhere to declare the service. The next upgrade declares it.
const declares = documents && existsSync(path.join(source, 'supabase/migrations/20261226070000_installed_capabilities.sql'))
// Every refusal that depends on the extension comes before the first write, so it leaves the server as it was.
if (extension) {
  if (!declares) throw new Error('This backend source is too old for an extension')
  await extension.check({ settings, publicUrl: settings.SUPABASE_PUBLIC_URL, source, commit: sourceCommit(source) })
}
const docker = (...args) => run('docker', args)
const packaged = offlinePackage(source)
await packaged?.load(docker)
const down = () => console.error('Setup stopped half-way and THE SERVER IS DOWN. What was installed is kept. After correcting the error below, run the same command again:\n  pnpm run setup:linux ' +
  process.argv.slice(2).join(' '))
let watched = false
/** Stops what takes requests until the installation is complete, and returns what had been serving. */
function pause() {
  const states = new Map(compose('ps', '--all', '--format', '{{.Service}}|{{.State}}').split('\n').map(line => line.split('|')))
  // Also one that is restarting: it would come back and take requests.
  const present = ['api-gw', 'functions', 'rest', 'gugu-files', ...addedNames].filter(name => states.has(name))
  paused = true
  if (!watched) {
    watched = true
    outliveTerminal()
    // Whatever throws from here on, the reader learns first that the server is down.
    process.on('uncaughtExceptionMonitor', () => { if (paused) down() })
    for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => {
      if (paused) {
        starting?.kill()
        down()
      }
      console.error('Interrupted.')
      process.exit(1)
    })
  }
  if (present.length) compose('stop', ...present)
  return present.filter(name => /^(running|restarting)$/.test(states.get(name)))
}
async function connect(options) {
  // As the database itself got it: Compose expands a "$" in .env.
  const { services } = JSON.parse(compose('config', '--format', 'json'))
  const password = services.db.environment.POSTGRES_PASSWORD
  const address = compose('port', 'db', '5432').trim().match(/^127\.0\.0\.1:(\d+)$/)
  if (!address) throw new Error('Expected a loopback database port')
  const db = new pg.Client({ host: '127.0.0.1', port: Number(address[1]), database: 'postgres', user: 'postgres', password, options })
  await db.connect()
  const query = async (sql, _readOnly, parameters) => {
    const result = await db.query(sql, parameters)
    return (Array.isArray(result) ? result.at(-1) : result).rows
  }
  return { db, query, restSchemas: services.rest.environment.PGRST_DB_SCHEMAS }
}
const functionsEnvironment = {
  GUGU_PUBLIC_SUPABASE_URL: '${SUPABASE_PUBLIC_URL}',
  // What server-info tells a client that has only the address: this installation's website and relay, when the operator set them.
  GUGU_SITE_ORIGIN: '${GUGU_SITE_ORIGIN:-}',
  GUGU_PUBLIC_RELAY_URL: '${GUGU_PUBLIC_RELAY_URL:-}',
  GUGU_SERVER_DOWNLOAD_BASE: '${GUGU_SERVER_DOWNLOAD_BASE:-}',
  // The proxies that append to X-Forwarded-For before a function runs: the gateway, plus the HTTPS proxy of a public address.
  GUGU_EDGE_PROXY_HOPS: `\${GUGU_EDGE_PROXY_HOPS:-${settings.SUPABASE_PUBLIC_URL?.startsWith('https:') ? 2 : 1}}`,
  ...oss && Object.fromEntries([...OSS_ENV, 'ATTACHMENTS_OBJECT_PREFIX'].map(name => [name, `\${${name}:-}`])),
  ...oss && { GUGU_FILES_INSPECT_URL: 'http://gugu-files:18321', GUGU_FILES_INSPECT_SECRET: '${GUGU_FILES_INSPECT_SECRET}' },
  ...documents && { GUGU_FILES_URL: 'http://gugu-files:18320' },
  ...extension?.environment(settings),
}
// The top-level declaration of the volumes the extension's services name.
function sharedVolumes() {
  const names = new Set([...studio?.volumes ?? [], ...added.flatMap(service => service.volumes?.(settings) ?? []).map(entry => entry.split(':')[0]).filter(source => /^[a-z][a-z0-9-]*$/.test(source))])
  return names.size ? 'volumes:\n' + [...names].map(name => `  ${name}:\n`).join('') : ''
}
const environmentLines = values => Object.entries(values).map(([name, value]) => `      ${name}: ${JSON.stringify(value)}\n`).join('')
const files = documents ? prepareFiles(stack, source, { pages: extension?.pages.routes, inspect: oss, studio: extension?.studio }) : null
// On a cold machine a service can need longer than the template's checks allow, and Compose gives up on an unhealthy one.
// As long as Compose waits; a container that exits still ends the wait at once.
// Replacing a command replaces all of it, so the template's is read first. `config` already writes a literal $ as $$.
const template = JSON.parse(run('docker', ['compose', '--env-file', '.env', '-f', 'docker-compose.yml', 'config', '--format', 'json']))
const studio = extension?.studio ? prepareStudio(stack, settings, template.services.db.image) : null
const studioServices = studio ? studioNames : []
const databaseCommand = [...template.services.db.command, '-c', 'max_files_per_process=700']
// Sign-in mails an hour. Auth's own 30 is used up by one team signing in on its first day. An extension may say otherwise.
const signInEnvironment = { GOTRUE_RATE_LIMIT_EMAIL_SENT: '${GOTRUE_RATE_LIMIT_EMAIL_SENT:-200}', ...extension?.authEnvironment?.(settings) }
// The extension's container that answers on the API's port in the gateway's place, so that a proxy already pointed at that
// port reaches it unchanged. The gateway then publishes nothing.
const front = added.find(service => !service.entry && service.takesApiPort?.(settings))
const composed = `x-patient: &patient
  start_period: 240s
# Without a limit a container's log grows until the disk is full.
x-rotated: &rotated
  driver: json-file
  options: { max-size: "20m", max-file: "3" }
services:
${studio ? studio.services : `  studio:
    profiles: [dashboard]
  meta:
    profiles: [dashboard]
`}  supavisor:
    profiles: [pooler]
  db:
    container_name: !reset null
    healthcheck: *patient
    ports: !override ["127.0.0.1::5432"]
    # A container may get 1024 open files, and a process that keeps 1000 tables and indexes open leaves the search
    # extension none: saving a message then fails with "Too many open files".
    command: ${JSON.stringify(databaseCommand)}
  api-gw:
    container_name: !reset null
    healthcheck: *patient
    ports: !override ${front ? '[]' : '["127.0.0.1:\${API_GW_HTTP_PORT:-8000}:8000"]'}
${documents ? `    volumes:
      - ./volumes/gugu-files/lds.template.yaml:/etc/envoy/lds.template.yaml:ro
      - ./volumes/gugu-files/cds.yaml:/etc/envoy/cds.yaml:ro
  gugu-files:
    healthcheck: *patient
${files.service}
` : ''}  auth:
    container_name: !reset null
    healthcheck: *patient
    environment:
      # A phone number always takes a text message code, whatever .env says. The template turns this off,
      # and existing installations still carry its setting.
      GOTRUE_SMS_AUTOCONFIRM: "false"
      GOTRUE_MAILER_OTP_LENGTH: "6"
      GOTRUE_MAILER_TEMPLATES_MAGIC_LINK: http://gugu-templates/otp.html
      GOTRUE_MAILER_TEMPLATES_CONFIRMATION: http://gugu-templates/otp.html
      GOTRUE_MAILER_SUBJECTS_MAGIC_LINK: "\${GOTRUE_MAILER_SUBJECTS_MAGIC_LINK:-${signInSubject}}"
      GOTRUE_MAILER_SUBJECTS_CONFIRMATION: "\${GOTRUE_MAILER_SUBJECTS_CONFIRMATION:-${signInSubject}}"
` + environmentLines(signInEnvironment) + `  gugu-templates:
    image: nginx:1.29-alpine
    restart: unless-stopped
    volumes: ["./volumes/gugu-mail:/usr/share/nginx/html:ro"]
  rest:
    container_name: !reset null
    healthcheck: *patient
    environment:
      # Not a schema, on purpose. The list is in the database (exposeSchemas in scripts/setup-common.mjs), and whatever
      # cannot read it there finds no such schema, answers 503 and tries again. Do not put the list here.
      PGRST_DB_SCHEMAS: ${schemaPlaceholder}
${studio ? `      # The connection pool's numbers, for the other services of this stack. It listens on the container's own name, so the
      # image's readiness check still finds it; nothing publishes the port.
      PGRST_ADMIN_SERVER_HOST: rest
` : ''}  realtime:
    container_name: !reset null
    healthcheck: *patient
    # One open file per connected client.
    ulimits:
      nofile: { soft: 65536, hard: 524288 }
    environment:
      RLIMIT_NOFILE: "65536"
  storage:
    container_name: !reset null
    healthcheck: *patient
    environment:
      # The template refuses any object over 50 MiB. What a file may be is each bucket's limit and the database's;
      # this is only the most a server carries.
      FILE_SIZE_LIMIT: "5368709120"
  imgproxy:
    container_name: !reset null
    healthcheck: *patient
  functions:
    container_name: !reset null
    healthcheck: *patient
    environment:
` + environmentLines(functionsEnvironment) + (inbox ? `  gugu-inbox:
    image: ${inboxImage}
    restart: unless-stopped
    ports: ["127.0.0.1:\${GUGU_INBOX_PORT:-8025}:8025"]
` : '') + (extension ? `  gugu-pages:
    image: nginx:1.29-alpine
    restart: unless-stopped
    volumes: ["./volumes/gugu-pages:/usr/share/nginx/html:ro"]
` : '') + added.map(service => {
  const { name, entry, port: own, portSetting, environment } = service
  const volumes = [...entry ? [`./volumes/${name}:/app:ro`] : [], ...service.volumes?.(settings) ?? []]
  const ports = entry ? [`127.0.0.1:\${${portSetting}:-${own}}:${own}`] : service.publish(settings)
  const test = entry ? ['CMD', 'node', '-e', `fetch('http://127.0.0.1:${own}/').then(r => process.exit(r.ok ? 0 : 1), () => process.exit(1))`]
    : ['CMD', 'wget', '-q', '-O', '/dev/null', `http://127.0.0.1:${own}/`]
  return `  ${name}:
${entry ? `    image: ${serviceImage}
    user: node
    working_dir: /app
    command: ${JSON.stringify(['node', entry])}
` : `    image: ${serviceImageName(service)}
    pull_policy: never
`}    restart: unless-stopped
    volumes: ${JSON.stringify(volumes)}
    ports: ${JSON.stringify(ports)}
    healthcheck:
      <<: *patient
      interval: 5s
      test: ${JSON.stringify(test)}
` + (Object.keys(environment).length ? '    environment:\n' + environmentLines(environment) : '')
}).join('')
// Every service, each at the top of its entry: the services are the only lines indented by two that end in a colon.
const overrides = composed.replace(/^(  [a-z][a-z0-9-]*:)\n/gm, '$1\n    logging: *rotated\n') + sharedVolumes()
// The configuration as it would be, read before anything is written or stopped: every refusal that depends on it comes now.
const configured = (file, input) => JSON.parse(run('docker', ['compose', '--env-file', '.env', '-f', 'docker-compose.yml', '-f', file, 'config', '--format', 'json'], input))
const planned = configured('-', overrides)
const active = run('docker', ['ps','-a','--filter','label=com.docker.compose.project=' + planned.name,
  '--format','{{.Label "com.docker.compose.project.working_dir"}}']).split('\n').filter(Boolean)
if (active.some(dir => dir !== stack)) throw new Error('The Compose project already belongs to another directory. Choose another project name.')
const apiPort = front ? settings.API_GW_HTTP_PORT || '8000' : planned.services['api-gw'].ports[0].published
if (front && !planned.services[front.name].ports?.some(p => p.host_ip === '127.0.0.1' && String(p.published) === String(apiPort))) {
  throw new Error(`The extension's ${front.name} takes the API port but does not publish 127.0.0.1:${apiPort}`)
}
const inboxPort = planned.services['gugu-inbox']?.ports[0]?.published
if (values['api-port'] && port(values['api-port']) !== Number(apiPort)) {
  throw new Error('--api-port differs from API_GW_HTTP_PORT. Omit the flag to keep the configured port, or update the port and URLs in the stack .env.')
}
if (values['inbox-port'] && port(values['inbox-port']) !== Number(inboxPort)) {
  throw new Error('--inbox-port differs from the stack .env. Omit the flag or set GUGU_INBOX_PORT when using the test inbox.')
}
const publicUrl = planned.services['api-gw'].environment.SUPABASE_PUBLIC_URL
const url = new URL(publicUrl)
const local = url.protocol === 'http:' && url.hostname === '127.0.0.1' && url.port === String(apiPort)
if ((!local && url.protocol !== 'https:') || url.origin !== publicUrl || (!local && inbox)) {
  throw new Error('Use a loopback HTTP origin for the local inbox, or configure an HTTPS origin and SMTP in .env')
}
if (planned.services.db.environment.POSTGRES_DB !== 'postgres' || planned.services.auth.environment.GOTRUE_MAILER_AUTOCONFIRM !== 'false') {
  throw new Error('Use the bundled postgres database and require email confirmation')
}
// A container of an extension publishes what the extension says; everything else stays on this machine.
const containers = added.filter(service => !service.entry)
if (Object.entries(planned.services).some(([name, s]) => !containers.some(c => c.name === name) && s.ports?.some(p => p.host_ip !== '127.0.0.1'))) {
  throw new Error('All published ports must bind to loopback')
}
// A first download of these would otherwise happen while the server is down, or fail there.
for (const image of studio ? [...studio.images, template.services.studio?.image, template.services.meta?.image] : []) {
  if (image && !run('docker', ['image', 'ls', '-q', image]).trim()) {
    console.log(`Downloading ${image}.`)
    run('docker', ['pull', '-q', image])
  }
}
// Read from what each container was created with: Docker lists no port of one that keeps restarting, and it holds it still.
function holds(service, published) {
  const ids = run('docker', ['ps', '-q', '--filter', 'label=com.docker.compose.project=' + planned.name, '--filter', 'label=com.docker.compose.service=' + service]).split('\n').filter(Boolean)
  return ids.some(id => Object.values(JSON.parse(run('docker', ['inspect', '--format', '{{json .HostConfig.PortBindings}}', id])) ?? {})
    .some(bindings => bindings?.some(binding => binding.HostPort === String(published))))
}
// Their images and ports, before anything stops: a build that fails or a port something else holds leaves the server running.
for (const service of containers) {
  const image = serviceImageName(service)
  if (!run('docker', ['image', 'ls', '-q', image]).trim()) {
    console.log(`Building the image of ${service.name}.`)
    run('docker', ['build', '-q', '-t', image, service.directory])
  }
  for (const published of planned.services[service.name].ports ?? []) {
    // The gateway hands the API port over: it is stopped before the entry starts.
    const owners = [service.name, ...service === front && String(published.published) === String(apiPort) ? ['api-gw'] : []]
    if (owners.some(name => holds(name, published.published))) continue
    const at = `${published.host_ip ?? '0.0.0.0'}:${published.published}`
    // Docker itself answers whether it can have the port; a setup without root cannot try one below 1024.
    try {
      run('docker', ['run', '--rm', '--network', 'bridge', '-p', `${at}:${published.target}`, '--entrypoint', 'true', image])
    } catch {
      throw new Error(`Nothing was changed. ${service.name} needs ${at}, and something else holds it. ` + (service.portInUse ?? 'Free the port, then run the same command again.'))
    }
  }
}
const { SUPABASE_ANON_KEY, SUPABASE_SERVICE_ROLE_KEY } = planned.services.functions.environment
if (!SUPABASE_ANON_KEY || !SUPABASE_SERVICE_ROLE_KEY) throw new Error('The function service needs its Supabase keys')
const mail = path.join(stack, 'volumes/gugu-mail')
const otp = path.join(mail, 'otp.html')
if (!existsSync(mail)) {
  mkdirSync(mail)
  chmodSync(mail, 0o755)
}
if (!lstatSync(mail).isDirectory()) throw Error('Expected a directory for the sign-in email template')
if (!existsSync(otp)) {
  writeFileSync(otp, signInMail, { flag: 'wx', mode: 0o644 })
  chmodSync(otp, 0o644)
}
if (!lstatSync(otp).isFile() || !(lstatSync(mail).mode & 0o001) || !(lstatSync(otp).mode & 0o004)) {
  throw Error('The mail container needs access to volumes/gugu-mail/otp.html. Restore the template and its directory permissions.')
}
// Whether an earlier run already installed the extension here. From then on sign-up is the operator's to open or close.
let extended = false
if (existsSync(composeFile) && existsSync(path.join(stack, 'volumes/db/data'))) {
  const reach = step => {
    try { return step() } catch (error) {
      throw new Error('Could not reach the database. Nothing was changed and no service was stopped. Check docker compose ps --all in the stack directory. ' + error.message)
    }
  }
  reach(() => compose('up', '-d', '--wait', '--wait-timeout', '240', '--no-recreate', 'db'))
  const asks = sql => run('docker', [...composeArgs, 'exec', '-T', 'db', 'psql', '-X', '-U', 'postgres', '-d', 'postgres', '-Atq', '-v', 'ON_ERROR_STOP=1', '-c', sql]).trim() === 't'
  const says = sql => reach(() => asks(sql))
  if (says("SELECT to_regclass('gugu_install.releases') IS NOT NULL")) {
    if (!extension && says("SELECT to_regnamespace('billing') IS NOT NULL")) {
      throw new Error('This server has an extension installed. Nothing was changed. Run setup:linux with the same --extension.')
    }
    if (!community.verifyInstalled) throw new Error('--source-dir holds another version than this setup. Nothing was changed and no service was stopped. Run the setup of that source, or omit --source-dir.')
    const { db, query } = await connect('-c default_transaction_read_only=on').catch(error => reach(() => { throw error }))
    try {
      extended = Boolean(extension && await extension.installed(query))
      if (extended) await extension.verify(db, community)
      else await community.verifyInstalled(query)
    } catch (error) {
      const what = packaged ? 'package' : 'source'
      throw new Error(`This ${what} cannot upgrade this server. Nothing was changed and no service was stopped.\n  Reason: ${error.message}\n` +
        `Running it again gives the same answer. Use a ${what} made for this server's version or a newer one. If someone gave it to you, ask them.`)
    } finally { await db.end() }
    const missing = extension && says('SELECT EXISTS (SELECT 1 FROM auth.users)') && backupMissing(stack)
    if (missing) {
      throw new Error(missing + ' Nothing was changed. Back up first, then run setup again:\n  pnpm run backup:linux --stack-dir ' + stack + ' --to <directory outside the stack>')
    }
    // A file's row says 'oss' whichever store holds its bytes, so changing the store under existing files would lose them.
    // What counts is the store the functions that take uploads were started with: a change that failed half-way has
    // written the Compose file and left them as they were.
    const functionsContainer = compose('ps', '-a', '-q', 'functions').trim()
    const usesOss = functionsContainer
      ? JSON.parse(run('docker', ['inspect', '--format', '{{json .Config.Env}}', functionsContainer])).some(entry => /^OSS_BUCKET=./.test(entry))
      : /^\s+OSS_BUCKET: /m.test(read(composeFile))
    if (oss !== usesOss) {
      // Stopped before the files are looked at, and until the new functions run: no upload can arrive in between.
      console.log('Stopping the services while the file store changes.')
      const stopped = pause()
      let unreadable = true
      try {
        const inStorage = "SELECT FROM storage.objects o WHERE o.bucket_id = 'attachments' AND o.name = b.object_name"
        unreadable = asks(`SELECT EXISTS (SELECT FROM chat.file_blobs b WHERE b.bucket_id = 'oss' AND b.state = 'live' AND ${oss ? 'EXISTS' : 'NOT EXISTS'} (${inStorage}))`)
      } finally {
        if (unreadable) {
          if (stopped.length) compose('up', '-d', '--wait', '--wait-timeout', '240', '--no-recreate', '--no-deps', ...stopped)
          paused = false
        }
      }
      if (unreadable) {
        throw new Error(oss
          ? 'This server already keeps files in its own storage, and setup does not move them to OSS. Nothing was changed. Remove the OSS and CDN settings from the stack .env to keep them readable.'
          : 'This server keeps files on OSS, and they cannot be read without it. Nothing was changed. Restore the OSS and CDN settings in the stack .env.')
      }
    }
    // Before the Compose file below stops naming them: whatever stops setup from here on, a service somebody creates again has its list.
    const own = await connect()
    try {
      // Older extensions could expose schemas through Compose alone. Keep that list until the upgrade
      // actually runs, without publishing any new schema named by the incoming extension.
      await exposeSchemas(own.query, schemas, own.restSchemas)
    } finally { await own.db.end() }
  }
}
// The file service reads an OSS upload to check it, for the functions alone.
if (oss && !settings.GUGU_FILES_INSPECT_SECRET) {
  settings.GUGU_FILES_INSPECT_SECRET = randomBytes(32).toString('hex')
  appendFileSync(envFile, '\nGUGU_FILES_INSPECT_SECRET=' + settings.GUGU_FILES_INSPECT_SECRET + '\n')
}
for (const name of extension?.secrets ?? []) {
  if (settings[name]) continue
  settings[name] = randomBytes(32).toString('hex')
  appendFileSync(envFile, `\n${name}=${settings[name]}\n`)
}
// Sign-up closed by the extension is set where an operator looks for it, and nowhere else.
if (extension?.closedSignUp && !extended && settings.DISABLE_SIGNUP !== 'true') {
  settings.DISABLE_SIGNUP = 'true'
  const line = /^DISABLE_SIGNUP=.*$/gm, text = read(envFile)
  writeFileSync(envFile, text.match(line) ? text.replace(line, 'DISABLE_SIGNUP=true') : text + '\nDISABLE_SIGNUP=true\n')
  console.log('Sign-up is closed on this server: DISABLE_SIGNUP=true is now set in the stack .env.')
}
files?.publish()
studio?.publish(planned.name)
writeFileSync(composeFile, overrides)
const { name: project, services, volumes } = configured('docker-compose.gugu.yml')
if (packaged) {
  packaged.fill(docker, { name: volumes['deno-cache'].name, project, image: services.functions.image })
}
console.log('Starting the Supabase services on loopback.')
// PostgREST cannot build its schema cache until the application schemas exist.
async function up(...names) {
  const progress = imageProgress(services, console.log, [...addedNames, ...studioServices])
  const phase = names.filter(name => !name.startsWith('-')).join(', ')
  const start = performance.now()
  let failure
  const timer = setInterval(() => progress.waiting(Math.floor((performance.now() - start) / 1000), phase), 15000)
  try {
    const child = spawn('docker', [...composeArgs, '--progress', 'plain', 'up', '-d', '--wait', '--wait-timeout', '240', ...names],
      { cwd: stack, env, stdio: ['ignore', 'ignore', 'pipe'], detached: paused })
    createInterface({ input: child.stderr }).on('line', progress.line)
    starting = child
    const [code, signal] = await once(child, 'close')
    if (code === 0) return
    failure = code ?? signal
  } catch (error) {
    failure = error.code ?? 'unknown'
  } finally {
    clearInterval(timer)
  }
  let status
  try {
    status = serviceStatus(compose('ps', '--all', '--format', '{{.Service}}|{{.State}}|{{.Health}}|{{.ExitCode}}'), [...addedNames, ...studioServices])
  } catch {
    status = 'Service status unavailable'
  }
  throw Error(`Starting ${phase} failed. docker compose up failed (${failure}). Command output withheld.` +
    progress.failure() + (status ? ' ' + status + '.' : '') + ' Check docker compose ps --all in the stack directory before retrying.')
}
await up('db', 'auth', 'realtime', 'storage', 'gugu-templates', ...(inbox ? ['gugu-inbox'] : []))
const functions = services.functions.environment
console.log('Checking the database and applying missing releases.')
const { db, query } = await connect()
try {
  const layered = Boolean(extension && await extension.installed(query))
  if (extension) {
    // Both layers change under one downtime: nobody waits for a lock, and no measured time limit is needed.
    console.log('Stopping the API, the functions and the document service until the installation is complete.')
    pause()
  }
  // An extension's schemas only now: while the old service runs, it must not be told of one that does not exist yet.
  await exposeSchemas(query, [...schemas, ...extension?.schemas ?? []])
  if (!layered) await installFoundation(query, { searchPartitions: 1 })
  // Only the Auth table owner prepares the optional index. All application releases run as postgres.
  if (!(await authAuditIndexPresent(query))) run('docker', [...composeArgs,
    'exec', '-T', 'db', 'psql', '-X', '-q', '-U', 'supabase_admin', '-d', 'postgres', '-v', 'ON_ERROR_STOP=1'],
    read(path.join(root, 'ops/auth-audit-retention-index.sql')))
  const { applied, versions } = layered ? { applied: [], versions: [] } : await installReleases(query)
  if (extension) {
    console.log(`Installing ${extension.name}${layered ? ' and the backend releases' : ''}.`)
    const journal = path.join(stack, 'gugu-setup.log')
    console.log('Its details go to ' + journal)
    await extension.install(db, community, { publicUrl, settings, log: line => appendFileSync(journal, new Date().toISOString() + ' ' + line + '\n', { mode: 0o600 }) })
    await declareCapabilities(db, extension.capabilities)
  }
  if (documents) {
    console.log('Configuring the document service.')
    await configureFiles(db, stack, functions.SUPABASE_JWKS, functions.GUGU_FILES_INSPECT_SECRET)
    // Bring the service up first. A failed build or health check must not advertise a live editor.
    const { image } = services['gugu-files']
    const built = run('docker', ['image', 'ls', '-q', image]).trim()
    await up('--no-deps', ...(built ? [] : ['--build']), '--force-recreate', 'gugu-files')
  }
  if (!layered) console.log(`Releases applied: ${applied.length} of ${versions.length}.`)
  console.log('Configuring attachments and deploying the API and functions.')
  await configureAttachments(query, 'http://api-gw:8000')
  // Keep the deployed functions untouched if the release ledger or an upgrade is refused.
  for (const name of [...edgeFunctions, '_shared']) {
    const dest = path.join(stack, 'volumes/functions', name)
    if (existsSync(dest) && !lstatSync(dest).isDirectory()) throw new Error('Unexpected function directory ' + name)
    cpSync(path.join(source, 'supabase/functions', name), dest, { recursive: true })
  }
  if (extension) {
    for (const name of [...extension.functions.names, '_shared']) {
      const from = path.join(extension.functions.directory, name)
      if (existsSync(from)) cpSync(from, path.join(stack, 'volumes/functions', name), { recursive: true })
    }
    const pages = path.join(stack, 'volumes/gugu-pages')
    mkdirSync(pages, { recursive: true })
    for (const file of Object.values(extension.pages.routes)) {
      cpSync(path.join(extension.pages.directory, file), path.join(pages, file), { recursive: true })
    }
    run('chmod', ['-R', 'a+rX', pages])
    await up('--no-deps', 'gugu-pages')
  }
  // Before the extension's services, which lead to them.
  if (studio) {
    await up('--no-deps', '--force-recreate', 'analytics')
    await up('--no-deps', '--force-recreate', ...studioServices.filter(name => name !== 'analytics'))
  }
  // Before the API opens again: a service that does not come up leaves the server closed, as any other half-way stop does.
  for (const { name, directory } of added) {
    const to = path.join(stack, 'volumes', name)
    // Only what this version has: an upgrade leaves no file of the last one behind.
    rmSync(to, { recursive: true, force: true })
    cpSync(directory, to, { recursive: true })
    run('chmod', ['-R', 'a+rX', to])
  }
  const behind = addedNames.filter(name => name !== front?.name)
  if (behind.length) await up('--no-deps', '--force-recreate', ...behind)
  await up('--no-deps', '--force-recreate', 'rest', 'functions')
  await up('--no-deps', '--force-recreate', 'api-gw')
  // After the gateway has let go of the port.
  if (front) await up('--no-deps', '--force-recreate', front.name)
  paused = false
  if (documents) {
    const probe = await fetch('http://127.0.0.1:' + apiPort + '/files/00000000-0000-4000-8000-000000000000', {
      redirect: 'manual', signal: AbortSignal.timeout(5000),
    })
    await probe.body?.cancel()
    if (probe.status !== 401) throw Error('Expected the document service to require a login, received HTTP ' + probe.status)
    // Clients cache the capability for the session. Offer it only after the gateway reaches the service.
    if (declares) await offerFiles(db)
  }
  // Last, so a half-way upgrade never lets clients go beyond what was there before. An older source has nowhere to keep it.
  if (existsSync(path.join(source, 'supabase/migrations/20261226179300_client_version.sql'))) await declareClientVersion(db, packaged?.clientVersion)
} finally { await db.end() }
console.log('Verifying backend capabilities through the loopback gateway.')
const response = await fetch('http://127.0.0.1:' + apiPort + '/rest/v1/rpc/capabilities', {
  method: 'POST', headers: { apikey: functions.SUPABASE_ANON_KEY }, signal: AbortSignal.timeout(15000),
})
if (!response.ok) throw new Error('Backend capabilities check failed with HTTP ' + response.status)
const result = await response.json()
if (declares && !result.capabilities?.includes('collab_files')) throw Error('Missing collab_files after setup')
// The runtime loads a function, and its npm packages, on the first request. Without them the server looks installed and sends no mail or file.
const silent = []
for (const name of [...edgeFunctions, ...extension?.functions.names ?? []]) {
  try {
    const answer = await fetch('http://127.0.0.1:' + apiPort + '/functions/v1/' + name, { headers: { apikey: functions.SUPABASE_ANON_KEY }, signal: AbortSignal.timeout(150000) })
    if ((await answer.text()).includes('BOOT_ERROR')) silent.push(name)
  } catch {
    // The others would wait as long for the same registry.
    silent.push(name)
    break
  }
}
if (silent.length) throw Error(`The server is up, but these functions do not start: ${silent.join(', ')}. They need their npm packages from registry.npmjs.org once. Run docker compose logs functions in the stack directory for the reason, then run setup again.`)
writeClientConfig(clientDir, publicUrl, functions.SUPABASE_ANON_KEY)
console.log(`Gugu backend installed. Verified the local API at http://127.0.0.1:${apiPort}.`)
console.log(inbox ? `Sign-in codes go to the local test inbox at http://127.0.0.1:${inboxPort}. Keep it private.`
  : 'The local test inbox is off. Verify SMTP delivery before inviting users.')
console.log(local ? 'Clients on another machine need a private tunnel or HTTPS setup.'
  : 'Public HTTPS and WebSocket access have not been tested.')
console.log(clientDir ? 'Start the client with GUGU_DB_TARGET=local and verify sign-in.'
  : 'No client configuration written. To configure a source checkout, rerun with --client-dir <path>.')
printConnection(publicUrl, functions.SUPABASE_ANON_KEY)
