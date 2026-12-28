// Preloaded into scripts/setup.mjs: stands in for the Management API, the Supabase CLI and the release installer.
import { registerHooks } from 'node:module'

const stubs = {
  './foundation.mjs': `export const installFoundation = async () => ({ installed: true })
export const authAuditIndexPresent = async () => true
export const installReleases = async () => ({ applied: [], versions: ['v1'] })`,
  'node:child_process': `export function execFile(file, [script, ...args], _options, callback) {
  // An executable every platform can start, and the script the installed CLI package really has.
  if (file !== process.execPath || !/[/\\\\]supabase[/\\\\]dist[/\\\\]supabase[.]js$/.test(script)) throw new Error('unexpected CLI launch ' + file + ' ' + script)
  if (process.env.FIXTURE_CLI_STDERR && args[2] === 'attachments') {
    return callback(Object.assign(new Error('Command failed'), { code: 1, stdout: process.env.FIXTURE_SERVICE, stderr: process.env.FIXTURE_CLI_STDERR }))
  }
  const keys = [{ name: 'anon', api_key: process.env.FIXTURE_ANON }, { name: 'service_role', api_key: process.env.FIXTURE_SERVICE }]
  callback(null, { stdout: args[1] === 'api-keys' ? JSON.stringify(keys) : '', stderr: '' })
}`,
}
registerHooks({
  resolve(specifier, context, next) {
    if (context.parentURL?.endsWith('/scripts/setup-cloud.mjs') && Object.hasOwn(stubs, specifier)) {
      return { url: 'data:text/javascript,' + encodeURIComponent(stubs[specifier]), shortCircuit: true }
    }
    return next(specifier, context)
  },
})

globalThis.fetch = async (url, init = {}) => {
  const suffix = new URL(url).pathname.replace(/^\/v1\/projects\/[^/]+/, '')
  const body = init.body ? JSON.parse(init.body) : null
  let result = {}
  if (suffix === '/postgrest') result = { db_schema: 'public' }
  if (suffix === '/config/auth' && !body) result = { smtp_host: 'smtp.invalid' }
  if (suffix === '/database/query') result = body.query.includes('AS ready') ? [{ ready: 'true' }] : []
  return new Response(JSON.stringify(result), { status: 200 })
}
