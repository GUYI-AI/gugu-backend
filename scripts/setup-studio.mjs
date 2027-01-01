// Supabase Studio and the log services, for an extension that puts them behind its own login. Docker-only wiring.
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { parse, stringify } from 'yaml'

const directory = 'volumes/gugu-studio'
const retention = fileURLToPath(new URL('log-retention.sh', import.meta.url))
const read = file => readFileSync(file, 'utf8')

/** The log store first: the others wait for it. */
export const studioNames = ['analytics', 'log-retention', 'meta', 'studio', 'vector']

// The stack runs without fixed container names, so a log line is told apart by its Compose service. The names on the right
// are the ones Studio's log pages ask for.
const renamed = `.appname = "supabase-" + to_string!(.label."com.docker.compose.service")
if .appname == "supabase-api-gw" { .appname = "supabase-envoy" }
if .appname == "supabase-realtime" { .appname = "realtime-dev.supabase-realtime" }
if .appname == "supabase-functions" { .appname = "supabase-edge-functions" }
del(.container_name)`

/** The template's log collector, reading this Compose project's containers only. */
export function projectVector(text, project) {
  const config = parse(text)
  const { docker_host: source } = config.sources ?? {}
  const program = config.transforms?.project_logs?.source
  const byName = '.appname = del(.container_name)'
  if (source?.type !== 'docker_logs' || !program?.includes(byName)) throw Error('Expected the Supabase log collector configuration in volumes/logs/vector.yml')
  delete source.exclude_containers
  source.include_labels = ['com.docker.compose.project=' + project]
  config.transforms.project_logs.source = program.replace(byName, renamed)
  return stringify(config, { lineWidth: 0 })
}

/**
 * The Compose entries for these services, the images they need, and publish(project), which writes the collector's
 * configuration. Nothing is written before that.
 */
export function prepareStudio(stack, settings, database) {
  const missing = ['DASHBOARD_USERNAME', 'DASHBOARD_PASSWORD', 'PG_META_CRYPTO_KEY', 'LOGFLARE_PUBLIC_ACCESS_TOKEN',
    'LOGFLARE_PRIVATE_ACCESS_TOKEN', 'DOCKER_SOCKET_LOCATION'].filter(name => !settings[name])
  if (missing.length) throw Error('Nothing was changed. Studio and the log services need these settings in the stack .env: ' + missing.join(', ') +
    '. The names and their meaning are in .env.example.')
  const files = ['docker-compose.logs.yml', 'volumes/logs/vector.yml'].map(name => {
    const file = path.join(stack, name)
    if (!lstatSync(file, { throwIfNoEntry: false })?.isFile()) throw Error('Nothing was changed. Missing stack file ' + name + '. Restore it from the matching Docker template.')
    return file
  })
  const { analytics, vector, studio } = parse(read(files[0])).services
  for (const service of [analytics, vector]) {
    delete service.container_name
    service.healthcheck.start_period = '240s'
  }
  vector.volumes = vector.volumes.map(entry => entry.replace('./volumes/logs/vector.yml', `./${directory}/vector.yml`))
  // Once when it starts and then daily. The database image has psql.
  const cleaner = {
    restart: 'unless-stopped',
    depends_on: { analytics: { condition: 'service_healthy' } },
    // The image's own check asks for a database server in the container. Disabling it fails `up --wait`.
    healthcheck: { test: ['CMD', 'true'] },
    entrypoint: ['bash', '-c', 'while true; do bash /log-retention.sh; sleep 86400; done'],
    environment: { PGHOST: '${POSTGRES_HOST}', PGPORT: '${POSTGRES_PORT}', PGUSER: 'supabase_admin', PGPASSWORD: '${POSTGRES_PASSWORD}',
      GATEWAY_RETENTION_DAYS: '${GATEWAY_RETENTION_DAYS:-7}', DEFAULT_RETENTION_DAYS: '${DEFAULT_RETENTION_DAYS:-30}',
      KEEP_SOURCES: '${KEEP_SOURCES:-gotrue.logs.prod}' },
    volumes: [`./${directory}/log-retention.sh:/log-retention.sh:ro`, 'gugu-log-retention:/var/lib/gugu-log-retention'],
  }
  const indented = value => stringify(value, { lineWidth: 0 }).trimEnd().split('\n').map(line => '    ' + line).join('\n') + '\n'
  const services = `  studio:
    container_name: !reset null
    healthcheck: *patient
` + indented({ depends_on: studio.depends_on, environment: studio.environment }) + `  meta:
    container_name: !reset null
  analytics:
` + indented(analytics) + `  vector:
` + indented(vector) + `  log-retention:
` + indented({ image: database, ...cleaner })
  const publish = project => {
    const config = path.join(stack, directory)
    if (!existsSync(config)) mkdirSync(config)
    const file = path.join(config, 'vector.yml')
    writeFileSync(file, projectVector(read(files[1]), project))
    chmodSync(file, 0o644)
    const script = path.join(config, 'log-retention.sh')
    writeFileSync(script, read(retention))
    chmodSync(script, 0o644)
  }
  return { services, images: [analytics.image, vector.image], volumes: ['gugu-log-retention'], publish }
}
