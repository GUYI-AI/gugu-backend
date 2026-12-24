// Docker-only wiring. A hosted Supabase project can still serve read-only documents through attachments.
import { randomBytes } from 'node:crypto'
import { chmodSync, chownSync, closeSync, existsSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { parse, stringify } from 'yaml'
import { newFilesPassword } from './files-login.mjs'

const cluster = 'gugu-files'
const read = file => readFileSync(file, 'utf8')

// Keep the upstream templates untouched so rerunning setup after an upstream upgrade uses the new routes.
export function filesGateway(lds, cds) {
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

export function prepareFiles(stack, source) {
  const envoy = path.join(stack, 'volumes/api/envoy')
  const config = path.join(stack, directory)
  if (!existsSync(config)) mkdirSync(config)
  if (!lstatSync(config).isDirectory()) throw Error('Expected a document service configuration directory')
  const files = ['lds.template.yaml', 'cds.yaml']
  const generated = filesGateway(...files.map(name => read(path.join(envoy, name))))
  files.forEach((name, i) => {
    const file = path.join(config, name)
    if (existsSync(file) && !lstatSync(file).isFile()) throw Error('Expected an ordinary generated Envoy file')
    writeFileSync(file, generated[i], { mode: 0o644 })
    chmodSync(file, 0o644)
  })
  return stringify({
    build: { context: source.replaceAll('$', '$$$$'), dockerfile: 'services/files/Dockerfile' },
    restart: 'unless-stopped',
    user: process.getuid() === 0 ? '1000:1000' : process.getuid() + ':' + process.getgid(),
    environment: { FILES_HOST: '0.0.0.0', FILES_DB_URL_FILE: '/run/files/db-url', FILES_JWKS_FILE: '/run/files/jwks' },
    volumes: ['db-url', 'jwks'].map(name => `./${directory}/private/${name}:/run/files/${name}:ro`),
  }).trimEnd().split('\n').map(line => '    ' + line).join('\n')
}

export async function configureFiles(db, stack, keys) {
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
}

// Keep the original function rather than freezing the result of an operator's dynamic capability check.
export async function offerFiles(db) {
  await db.query(`DO $setup$
  BEGIN
    IF 'collab_files' = ANY(hooks.capabilities()) THEN RETURN; END IF;
    IF to_regprocedure('hooks.capabilities_before_files()') IS NOT NULL THEN
      RAISE EXCEPTION 'Document service capability hook changed. Preserve the existing hooks and add collab_files.';
    END IF;
    ALTER FUNCTION hooks.capabilities() RENAME TO capabilities_before_files;
    CREATE FUNCTION hooks.capabilities() RETURNS text[]
    LANGUAGE sql STABLE SET search_path = pg_catalog
    AS $body$ SELECT array_append(array_remove(hooks.capabilities_before_files(), 'collab_files'), 'collab_files') $body$;
    REVOKE ALL ON FUNCTION hooks.capabilities() FROM PUBLIC, anon, authenticated, service_role;
  END $setup$`)
}
