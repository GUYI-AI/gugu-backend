// Docker-only wiring. A hosted Supabase project can still serve read-only documents through attachments.
import { createHash, randomBytes } from 'node:crypto'
import { chmodSync, chownSync, closeSync, existsSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { parse, stringify } from 'yaml'
import { newFilesPassword } from './files-login.mjs'

const cluster = 'gugu-files'
const read = file => readFileSync(file, 'utf8')

// Keep the upstream templates untouched so rerunning setup after an upstream upgrade uses the new routes.
// pages: exact URL paths an extension serves from the API origin, each to one file of the gugu-pages service.
// A path whose file is its own index.html is also served with a trailing slash, as web servers do for a directory.
export function filesGateway(lds, cds, pages = {}, { studio = false } = {}) {
  const listeners = parse(lds)
  const clusters = parse(cds)
  const manager = listeners.resources.find(l => l.name === 'supabase')?.filter_chains[0].filters
    .find(f => f.name === 'envoy.filters.network.http_connection_manager')?.typed_config
  const routes = manager?.route_config?.virtual_hosts.find(h => h.name === 'supabase_host')?.routes
  const functions = routes?.find(r => r.name === 'functions-v1-all')
  if (!functions?.typed_per_filter_config || !manager.upgrade_configs?.some(u => u.upgrade_type === 'websocket')) {
    throw Error('Expected the Supabase Envoy functions route and WebSocket support')
  }
  if (clusters.resources.some(c => c.name === cluster) || routes.some(r => r.name === cluster || r.name === 'gugu-files-root'
    || [r.match?.path, r.match?.prefix, r.match?.path_separated_prefix].some(p => p === '/files' || p === '/files/'))) {
    throw Error('The upstream Envoy template already routes /files. Reconcile it with the bundled document service before installing.')
  }
  // Like the functions host, the file service verifies each request itself. The socket has no trailing slash.
  const route = (name, match) => ({
    name, match, route: { cluster, prefix_rewrite: '/', timeout: '0s' },
    typed_per_filter_config: structuredClone(functions.typed_per_filter_config),
  })
  routes.splice(routes.indexOf(functions), 0, route('gugu-files-root', { path: '/files' }), route(cluster, { prefix: '/files/' }))
  clusters.resources.push({
    '@type': 'type.googleapis.com/envoy.config.cluster.v3.Cluster',
    name: cluster, type: 'STRICT_DNS', connect_timeout: '5s',
    load_assignment: { cluster_name: cluster, endpoints: [{ lb_endpoints: [
      { endpoint: { address: { socket_address: { address: cluster, port_value: 18320 } } } },
    ] }] },
  })
  if (Object.keys(pages).length) {
    // First, so that the routes with a prefix do not take them.
    const paths = Object.entries(pages).flatMap(([url, file]) =>
      (file === url.slice(1) + '/index.html' ? [url, url + '/'] : [url]).map(at => [at, file]))
    routes.unshift(...paths.map(([url, file]) => ({
      name: 'gugu-page' + url.replaceAll('/', '-'), match: { path: url }, route: { cluster: 'gugu-pages', prefix_rewrite: '/' + file },
      typed_per_filter_config: structuredClone(functions.typed_per_filter_config),
    })))
    const upstream = structuredClone(clusters.resources.at(-1))
    upstream.name = upstream.load_assignment.cluster_name = 'gugu-pages'
    upstream.load_assignment.endpoints[0].lb_endpoints[0].endpoint.address.socket_address = { address: 'gugu-pages', port_value: 80 }
    clusters.resources.push(upstream)
  }
  // An extension that serves Studio itself: the API origin, which every client reaches, no longer leads to it.
  if (studio) {
    const host = manager.route_config.virtual_hosts.find(h => h.name === 'supabase_host')
    host.routes = host.routes.filter(r => !['studio', 'meta'].includes(r.route?.cluster))
  }
  return [listeners, clusters].map(config => stringify(config, { lineWidth: 0 }))
}

const login = 'gugu_files_app'
const directory = 'volumes/gugu-files'
function ensurePrivateDir(stack) {
  const dir = path.join(stack, directory, 'private')
  if (!existsSync(dir)) mkdirSync(dir, { mode: 0o700 })
  const stat = lstatSync(dir)
  if (!stat.isDirectory() || (stat.mode & 0o077) !== 0) throw Error('Expected a private directory for the document service')
  return dir
}

function privateFile(file, text, mode) {
  const temp = file + '.' + randomBytes(8).toString('hex')
  const fd = openSync(temp, 'wx', mode)
  try {
    try { writeFileSync(fd, text) } finally { closeSync(fd) }
    // The image runs as node. A non-root installer uses its own uid.
    if (process.getuid() === 0) chownSync(temp, 1000, 1000)
    renameSync(temp, file)
  } catch (cause) {
    unlinkSync(temp)
    throw cause
  }
}

// Everything the image is built from. The same source gets the same name, so an image that is already here is used as it is:
// nothing is built or fetched again, and a server without a registry can be given the image beforehand.
export function filesImage(source) {
  const hash = createHash('sha256')
  const add = name => {
    const file = path.join(source, name)
    if (!statSync(file).isDirectory()) return hash.update(JSON.stringify([name, createHash('sha256').update(readFileSync(file)).digest('hex')]))
    for (const entry of readdirSync(file).sort()) if (entry !== 'node_modules') add(name + '/' + entry)
  }
  for (const name of ['package.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml', 'packages/files-core', 'services/files']) add(name)
  return 'gugu-files:' + hash.digest('hex').slice(0, 16)
}

/** The service for the Compose file, and publish(), which writes its gateway configuration. Nothing is written before that. */
export function prepareFiles(stack, source, { pages, inspect, studio } = {}) {
  const envoy = path.join(stack, 'volumes/api/envoy')
  const config = path.join(stack, directory)
  if (existsSync(config) && !lstatSync(config).isDirectory()) throw Error('Expected a document service configuration directory')
  const files = ['lds.template.yaml', 'cds.yaml']
  const generated = filesGateway(...files.map(name => read(path.join(envoy, name))), pages, { studio })
  const targets = files.map(name => path.join(config, name))
  if (targets.some(file => existsSync(file) && !lstatSync(file).isFile())) throw Error('Expected an ordinary generated Envoy file')
  const publish = () => {
    if (!existsSync(config)) mkdirSync(config)
    targets.forEach((file, i) => {
      writeFileSync(file, generated[i], { mode: 0o644 })
      chmodSync(file, 0o644)
    })
  }
  const service = stringify({
    image: filesImage(source),
    pull_policy: 'never',
    build: { context: source.replaceAll('$', '$$$$'), dockerfile: 'services/files/Dockerfile' },
    restart: 'unless-stopped',
    user: process.getuid() === 0 ? '1000:1000' : process.getuid() + ':' + process.getgid(),
    environment: { FILES_HOST: '0.0.0.0', FILES_DB_URL_FILE: '/run/files/db-url', FILES_JWKS_FILE: '/run/files/jwks',
      // The internal port stays off the gateway; with inspection the functions reach it over the Compose network.
      ...inspect && { FILES_ADMIN_HOST: '0.0.0.0', FILES_INSPECT_SECRET_FILE: '/run/files/inspect-secret' } },
    volumes: ['db-url', 'jwks', ...inspect ? ['inspect-secret'] : []].map(name => `./${directory}/private/${name}:/run/files/${name}:ro`),
  }).trimEnd().split('\n').map(line => '    ' + line).join('\n')
  return { service, publish }
}

export async function configureFiles(db, stack, keys, inspectSecret) {
  if (!keys || !JSON.parse(keys)?.keys?.length) throw Error('The document service needs the Edge key set')
  const dir = ensurePrivateDir(stack)
  const url = path.join(dir, 'db-url')
  const pending = url + '.pending'
  const role = await db.query("SELECT rolcanlogin AND NOT (rolsuper OR rolbypassrls OR rolcreaterole OR rolcreatedb OR rolreplication) AS restricted, pg_has_role(oid, 'gugu_files', 'USAGE') AS member FROM pg_roles WHERE rolname=$1", [login])
  if (role.rowCount) {
    // A lost COMMIT response or interrupted rename can leave only the staged file.
    const file = existsSync(url) ? url : pending
    const stat = lstatSync(file, { throwIfNoEntry: false })
    if (!role.rows[0].restricted || !role.rows[0].member || !stat?.isFile() || (stat.mode & 0o077) !== 0) {
      throw Error('Existing document service login does not match this installation. Restore its original connection file.')
    }
    if (file === pending) renameSync(pending, url)
  } else {
    if (existsSync(url)) throw Error('The document service login is missing from this database')
    const { password, verifier } = await newFilesPassword(db)
    let staged = false
    await db.query('BEGIN')
    try {
      await db.query(`CREATE ROLE ${login} LOGIN INHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS
        CONNECTION LIMIT 16 IN ROLE gugu_files PASSWORD '${verifier}'`)
      await db.query(`ALTER ROLE ${login} SET statement_timeout = '10s'`)
      // Verify storage before committing the login, but publish the connection only after COMMIT.
      privateFile(pending, `postgresql://${login}:${password}@db:5432/postgres`, 0o600)
      staged = true
      const result = await db.query('COMMIT')
      if (result.command !== 'COMMIT') throw Error('Document login transaction did not commit')
    } catch (cause) {
      try {
        await db.query('ROLLBACK')
        if (staged) unlinkSync(pending)
      } catch (cleanup) {
        throw new AggregateError([cleanup], 'Could not provision or clean up the document service login', { cause })
      }
      throw new Error('Could not provision the document service login', { cause })
    }
    renameSync(pending, url)
  }
  privateFile(path.join(dir, 'jwks'), keys, 0o400)
  if (inspectSecret) privateFile(path.join(dir, 'inspect-secret'), inspectSecret, 0o400)
}

// Clients open the document service once public.capabilities() names it.
export const offerFiles = db => db.query("INSERT INTO gugu_install.capabilities(name) VALUES ('collab_files') ON CONFLICT DO NOTHING")

// Switches an operator declares by hand (README): no extension's list takes them back.
const operatorCapabilities = ['ai_content_label', 'mobile_push']

/** With an extension the list is what it declares, whatever an earlier version of it left, beside the operator's switches. */
export const declareCapabilities = (db, names) => db.query(`WITH gone AS (DELETE FROM gugu_install.capabilities WHERE name <> ALL ($1::text[] || $2::text[]))
  INSERT INTO gugu_install.capabilities(name) SELECT name FROM unnest($1::text[]) WITH ORDINALITY AS declared(name, n) ORDER BY n ON CONFLICT DO NOTHING`, [names, operatorCapabilities])

// The newest client a server from a package supports (scripts/package-linux.mjs). Any other installation names none,
// and one it named before is taken back.
export const declareClientVersion = (db, version) => version
  ? db.query(`INSERT INTO gugu_install.client_version (version) VALUES ($1)
      ON CONFLICT (singleton) DO UPDATE SET version = excluded.version`, [version])
  : db.query('DELETE FROM gugu_install.client_version')
