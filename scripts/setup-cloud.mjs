import { execFile } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { apiSchemas, codeLine, configureAttachments, edgeFunctions } from './setup-common.mjs'
import { authAuditIndexPresent, installFoundation, installReleases } from './foundation.mjs'

const exec = promisify(execFile)
const root = fileURLToPath(new URL('../', import.meta.url))

/**
 * Install or upgrade the backend in one Supabase Cloud project. Returns the public connection values.
 * onStep('database' | 'functions', done, total) follows the work; log and warn take the lines written for a terminal.
 * signal ends it: the request or the CLI command it is waiting for is given up. What was installed stays.
 */
export async function installCloud({ ref, token, signal, onStep = () => {}, log = console.log, warn = console.warn }) {
  async function api(suffix, method = 'GET', body) {
    const response = await fetch('https://api.supabase.com/v1/projects/' + encodeURIComponent(ref) + suffix, {
      method, signal, headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    })
    const text = await response.text()
    // The body carries the database's own error (SQLSTATE and message); request bodies and the token are not echoed.
    if (!response.ok) throw new Error('Supabase Management API ' + suffix + ' failed: HTTP ' + response.status + (text ? ': ' + text.slice(0, 2000) : ''))
    return text ? JSON.parse(text) : null
  }
  async function query(sql, readOnly = false, parameters) {
    const result = await api('/database/query', 'POST', { query: sql, read_only: readOnly, ...(parameters ? { parameters } : {}) })
    if (!Array.isArray(result)) throw new Error('Unexpected Supabase query response; installation is not verified')
    return result
  }
  async function cli(args) {
    // The package's own script: node_modules/.bin holds shell shims, which Windows cannot start this way.
    try { return await exec(process.execPath, [path.join(root, 'node_modules/supabase/dist/supabase.js'), ...args], { cwd: root, signal, env: { ...process.env, SUPABASE_ACCESS_TOKEN: token }, maxBuffer: 8 * 1024 * 1024 }) }
    catch (error) {
      // stderr only: on stdout the CLI prints the project keys.
      const reason = String(error.stderr ?? '').replaceAll(token, '[redacted]').replace(/\bsbp?_[\w-]+|\beyJ[\w.-]+/g, '[redacted]').trim().slice(-2000)
      const command = args.slice(0, args.findIndex((arg) => arg.startsWith('--'))).join(' ')
      throw new Error('Supabase CLI ' + command + ' failed (exit ' + (error.code ?? error.signal ?? 'unknown') + '): ' + (reason || 'it gave no reason'))
    }
  }

  onStep('database', 0, 1)
  await api('')
  const result = await installFoundation(query, { searchPartitions: 1 })
  log(result.installed ? 'Foundation installed and verified.' : 'Matching foundation verified; existing data preserved.')
  const auditIndex = await authAuditIndexPresent(query)
  // A Management API request takes over a second however small it is, so send releases in batches.
  const upgrade = await installReleases(query, { batchSize: 25, onRelease: (version, position, total) => log('[' + position + '/' + total + '] ' + version) })
  log(upgrade.applied.length ? upgrade.applied.length + ' releases applied.' : 'All ' + upgrade.versions.length + ' releases already installed.')
  if (!auditIndex) warn('NOTE: auth.audit_log_entries has no time index, so the 180-day sign-in log cleanup scans the table. Once the log is large, the cleanup job stops within its 2 s limit and records each failure in cron.job_run_details (job auth-audit-retention). Only the table owner can add the index: on Supabase Cloud, ask Supabase support to run ops/auth-audit-retention-index.sql (the dashboard SQL editor runs as postgres and is refused); self-hosted, run it with psql as supabase_admin.')
  const currentRest = await api('/postgrest')
  const schemas = new Set(String(currentRest.db_schema || 'public').split(',').map((item) => item.trim()).filter(Boolean))
  for (const schema of apiSchemas) schemas.add(schema)
  await api('/postgrest', 'PATCH', { db_schema: [...schemas].join(',') })
  const publicUrl = 'https://' + ref + '.supabase.co'
  // The client signs in with a 6-digit email code; new projects default to 8 digits and link-only templates.
  const auth = await api('/config/auth')
  const authPatch = { mailer_otp_length: 6 }
  const templates = ['mailer_templates_magic_link_content', 'mailer_templates_confirmation_content']
    .filter((key) => !String(auth[key] || '').includes('{{ .Token }}'))
  // Supabase refuses template edits on free projects that still use the built-in email provider.
  if (auth.smtp_host) for (const key of templates) authPatch[key] = codeLine + String(auth[key] || '')
  await api('/config/auth', 'PATCH', authPatch)
  if (templates.length && !auth.smtp_host) warn('WARNING: sign-in emails do not contain the 6-digit code yet. Configure custom SMTP (docs/self-hosting-smtp.md), then run setup again.')
  await api('/secrets', 'POST', [{ name: 'GUGU_PUBLIC_SUPABASE_URL', value: publicUrl }])
  for (const [done, name] of edgeFunctions.entries()) {
    onStep('functions', done, edgeFunctions.length)
    await cli(['functions', 'deploy', name, '--project-ref', ref, '--use-api'])
  }
  const keys = JSON.parse((await cli(['projects', 'api-keys', '--project-ref', ref, '--output', 'json'])).stdout)
  const anon = keys.find((key) => key.name === 'anon' && typeof key.api_key === 'string')?.api_key
  if (!anon) throw new Error('Project has no supported public anon key; no client configuration was written')
  await configureAttachments(query, publicUrl)
  return { publicUrl, anon }
}
