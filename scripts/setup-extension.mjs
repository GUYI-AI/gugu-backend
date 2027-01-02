import { createHash } from 'node:crypto'
import { existsSync, lstatSync, readdirSync, readFileSync, statSync } from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

/**
 * @@@setup-extension - a second layer on this backend, kept in its own checkout. setup:linux stays the only installer: the
 * extension says what it has, and setup copies, configures and starts it together with the community's own.
 * <checkout>/gugu-extension.mjs exports `extension`:
 *   name                     for messages
 *   capabilities             names clients are told about; the complete list for this server, besides the document service
 *   closedSignUp             true: the server starts with sign-up closed. Until the extension is installed, setup writes
 *                            DISABLE_SIGNUP=true in the stack .env; afterwards that line is the operator's. Functions of
 *                            the extension that make accounts through the Auth admin API, which the line does not reach,
 *                            have to ask Auth whether sign-up is open
 *   schemas                  added to what the Data API exposes. None if its own releases keep the list in the database
 *   functions                { directory, names }: Edge Functions, with the `_shared` folder beside them
 *   pages                    { directory, routes }: URL path on the API origin -> file; each is served as it is
 *   services                 optional. Programs run beside the other services. `name` starts with "gugu-"; `port` answers
 *                            GET / with 200 inside the container; `environment` is as below. `volumes(settings)`, optional,
 *                            adds Compose volume entries; a name that is no path is a volume the services can share.
 *                            A Node program, { name, directory, entry, port, portSetting, environment }: `directory` is
 *                            copied to the stack and mounted read-only, `node <entry>` runs in it, and only this machine
 *                            reaches it: 127.0.0.1:<port>, or the port the stack .env gives under `portSetting`.
 *                            A container of its own, { name, directory, port, publish, environment }: its image is built
 *                            from `directory`, which holds a Dockerfile, and is built or loaded before any service stops.
 *                            `publish(settings)` is its list of Compose ports, the only ones that may leave this machine.
 *                            `portInUse` is what to tell the operator when something else holds one of them.
 *                            `takesApiPort(settings)`, optional: true when this container publishes 127.0.0.1 on the API's
 *                            port (API_GW_HTTP_PORT) and the gateway publishes nothing
 *   studio                   optional. true: Supabase Studio and the log services run, and the API origin stops serving Studio
 *                            and the database admin API. Studio has no login of its own: a service of the extension serves it,
 *                            from studio:3000, behind one (DASHBOARD_USERNAME and DASHBOARD_PASSWORD of the stack .env)
 *   secrets                  optional. Names in the stack .env (GUGU_…) that setup fills with random values once
 *   environment(settings)    for the functions. Name a secret as "${NAME}" of the stack's .env, never its value:
 *                            the result is written to a Compose file
 *   authEnvironment(settings)  optional. The same, for the sign-in service: hooks and other GOTRUE_ settings of its own
 *   files                    what package:linux copies from the checkout: every file and folder the rest of this list reads
 *   check({ settings, publicUrl, source, commit })  throws before anything is changed when a setting is missing or the backend
 *                            source is not the one it was made for
 *   installed(query)         whether this database already has the layer. A layer creates the schema `billing`: that is how the
 *                            community installer knows it is there
 *   verify(db, community)    reads only. Throws when this source cannot bring that layer, and the backend below it, up to date.
 *                            Asked before the services stop, so a source that does not fit leaves the server running
 *   install(db, community, { publicUrl, settings, log })  brings the layer up to date. `log` takes lines for whoever
 *                            looks into a failure: they go to gugu-setup.log in the stack, not to the screen. On a database that has it, that includes
 *                            the community releases, in the order the two layers need; otherwise they are already in
 */
export async function loadExtension(directory, source) {
  if (!directory) return null
  const file = path.join(path.resolve(directory), 'gugu-extension.mjs')
  if (!existsSync(file)) throw Error('--extension must point to a checkout with gugu-extension.mjs')
  const { extension } = await import(pathToFileURL(file))
  const own = path.join(source, 'supabase/functions')
  const { directory: added, names } = extension.functions
  for (const name of names) {
    if (!/^[a-z][a-z0-9-]*$/.test(name) || !existsSync(path.join(added, name, 'index.ts'))) throw Error('The extension has no function ' + name)
    // Supabase's own entry point, which serves all the others.
    if (name === 'main' || existsSync(path.join(own, name))) throw Error('The extension and the backend both have a function ' + name)
  }
  for (const name of existsSync(path.join(added, '_shared')) ? readdirSync(path.join(added, '_shared')) : []) {
    if (existsSync(path.join(own, '_shared', name))) throw Error('The extension and the backend both have _shared/' + name)
  }
  for (const [url, page] of Object.entries(extension.pages.routes)) {
    if (!/^(\/[a-z0-9._-]+)+$/.test(url) || /^\/(auth|rest|realtime|storage|functions|graphql|files|pg|mcp|sso|\.well-known)(\/|$)/.test(url)) throw Error('The extension cannot serve ' + url)
    if (!lstatSync(path.join(extension.pages.directory, page)).isFile()) throw Error('The extension has no page ' + page)
  }
  for (const { name, directory, entry } of extension.services ?? []) {
    // A Node program's files are copied over volumes/<name> in the stack.
    if (!/^gugu-[a-z]+$/.test(name) || ['gugu-files', 'gugu-pages', 'gugu-inbox', 'gugu-templates', 'gugu-mail'].includes(name)) throw Error('The extension cannot add a service ' + name)
    if (!lstatSync(path.join(directory, entry ?? 'Dockerfile'), { throwIfNoEntry: false })?.isFile()) throw Error('The extension has no service ' + name)
  }
  for (const name of extension.secrets ?? []) if (!/^GUGU_[A-Z_]+$/.test(name)) throw Error('The extension cannot generate ' + name)
  return extension
}

/** The image of a service that is a container of its own. The same files get the same name. */
export function serviceImageName({ name, directory }) {
  const hash = createHash('sha256')
  for (const file of readdirSync(directory, { recursive: true }).sort()) {
    if (statSync(path.join(directory, file)).isDirectory()) continue
    hash.update(JSON.stringify([file, createHash('sha256').update(readFileSync(path.join(directory, file))).digest('hex')]))
  }
  return name + ':' + hash.digest('hex').slice(0, 16)
}

const day = 24 * 60 * 60 * 1000
/** Why the last backup does not cover this upgrade, or ''. scripts/backup-linux.mjs writes the record. */
export function backupMissing(stack, now = Date.now()) {
  let record
  try { record = JSON.parse(readFileSync(path.join(stack, '.gugu-backup.json'), 'utf8')) } catch { return 'No backup of this server is on record.' }
  if (!(now - Date.parse(record.at) < day)) return 'The last backup is more than a day old.'
  if (statSync(record.file, { throwIfNoEntry: false })?.size !== record.bytes) return 'The last backup is no longer at ' + record.file + '.'
  return ''
}
