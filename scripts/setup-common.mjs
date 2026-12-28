import { chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { parseEnv } from 'node:util'

export const apiSchemas = ['public', 'identity', 'chat', 'moments']
/** What the Data API gets from its environment instead of a list. The name must not exist as a schema. */
export const schemaPlaceholder = 'settings_are_in_the_database'
export const edgeFunctions = ['server-login', 'attachments', 'group-webhook', 'bot-api', 'account-deletion', 'face', 'server-info']
export const codeLine = '<p>Your Gugu sign-in code: <strong>{{ .Token }}</strong></p>\n'
// The sign-in mail of a server this repository installs, in English and Chinese. The code stays out of the subject,
// which lock screens and mail logs show.
export const signInSubject = 'Your Gugu sign-in code · 咕咕登录验证码'
export const signInMail = '<!doctype html><html><head><meta charset="utf-8"></head><body>' + [
  ['en', 'Your Gugu sign-in code', 'Enter this code in Gugu to sign in:',
    'The code can be used once.', "If you didn't ask for this code, you can ignore this email."],
  ['zh-CN', '咕咕登录验证码', '请在咕咕中输入以下验证码完成登录：', '验证码仅可使用一次。', '如果不是你本人操作，可以忽略此邮件。'],
].map(([lang, title, enter, once, ignore]) => `<div lang="${lang}"><h1>${title}</h1><p>${enter}</p>`
  + '<p style="font-size:28px;letter-spacing:6px"><strong>{{ .Token }}</strong></p>'
  + `<p>${once}</p><p>${ignore}</p></div>`).join('<hr>') + '</body></html>\n'

export function checkClientDir(clientDir) {
  if (!clientDir) return
  const hint = '--client-dir must point to a Gugu source checkout containing package.json. Omit --client-dir for a backend-only install.'
  let manifest
  try {
    manifest = JSON.parse(readFileSync(path.join(clientDir, 'package.json'), 'utf8'))
  } catch {
    throw new Error(hint)
  }
  if (manifest?.name !== 'gugu') throw new Error(hint)
}

/**
 * @@@exposed-schemas - the Data API reads its settings from the role `authenticator` first and from its environment second. When it cannot
 * read the role's while it reconnects, it goes on with the environment alone. So the role has the list, the environment
 * has a name that cannot be loaded, and it serves nothing until it has read the role's settings again.
 * Adds to a list that is already there: an extension keeps its own.
 */
export async function exposeSchemas(query, schemas, previous = '') {
  const [row] = await query(`SELECT substr(c, length('pgrst.db_schemas=') + 1) AS list FROM pg_db_role_setting s, unnest(s.setconfig) c
    WHERE s.setrole = 'authenticator'::regrole AND s.setdatabase = 0 AND c LIKE 'pgrst.db\\_schemas=%'`, true)
  const present = row ? row.list.split(',').map(s => s.trim()).filter(Boolean) : []
  if (!row && previous && previous !== schemaPlaceholder) {
    const names = previous.split(',').map(s => s.trim()).filter(s => s && !schemas.includes(s))
    const existing = await query('SELECT nspname FROM pg_namespace WHERE nspname = ANY($1::text[])', true, [names])
    schemas = [...schemas, ...existing.map(r => r.nspname)]
  }
  if (schemas.every(schema => present.includes(schema))) return
  const wanted = [...new Set([...present, ...schemas])]
  const [{ statement }] = await query("SELECT format('ALTER ROLE authenticator SET pgrst.db_schemas = %L', $1::text) AS statement", true, [wanted.join(',')])
  await query(statement)
}

async function vaultSecret(query, name, value) {
  const existing = await query('SELECT id FROM vault.secrets WHERE name=$1', true, [name])
  if (existing.length) await query('SELECT vault.update_secret($1::uuid,$2::text)', false, [existing[0].id, value])
  else await query('SELECT vault.create_secret($1::text,$2::text)', false, [value, name])
}

// Native Supabase Storage reserves the bucket ceiling for each upload. Never replace operator settings.
export async function configureAttachments(query, url) {
  await vaultSecret(query, 'attachments_gc_url', url + '/functions/v1/attachments/gc')
  const GiB = 1024 ** 3
  const defaults = {
    storage_global_bytes: GiB, storage_account_bytes: GiB, storage_group_bytes: GiB,
    download_global_bytes: 4 * GiB, download_account_bytes: 4 * GiB, download_group_bytes: 4 * GiB,
    storage_warning_percent: 80, file_max_bytes: 25 * 1024 ** 2, upload_permit_seconds: 7200,
    upload_edge_seconds: 400, upload_sign_seconds: 7200, upload_inflight_seconds: 600,
    sign_window_seconds: 60, sign_account_count: 100, sign_group_count: 100,
  }
  // An empty installation has no inventory to reconcile. A populated bucket requires a verified inventory.
  await query(`INSERT INTO chat.file_transfer_limits AS existing(scope, scope_id, settings)
    SELECT 'global', '*', $1::jsonb || CASE WHEN
      NOT EXISTS (SELECT FROM storage.objects WHERE bucket_id IN ('attachments','workspace'))
      AND NOT EXISTS (SELECT FROM chat.file_transfer_storage WHERE state <> 'gone')
      THEN '{"inventory_ready":true}'::jsonb ELSE '{}'::jsonb END
    ON CONFLICT(scope, scope_id) DO UPDATE SET settings=excluded.settings || existing.settings, updated_at=now()
    WHERE existing.settings IS DISTINCT FROM (excluded.settings || existing.settings)`, false, [JSON.stringify(defaults)])
  const [limits] = await query("SELECT settings->>'inventory_ready' AS ready FROM chat.file_transfer_limits WHERE scope='global' AND scope_id='*'", true)
  if (limits?.ready !== 'true') console.warn('File transfers require a verified storage inventory. See docs/file-transfer-budgets.md.')
}

export function writeClientConfig(clientDir, publicUrl, anon) {
  if (!clientDir) return
  const directory = path.join(clientDir, '.envs')
  mkdirSync(directory, { recursive: true })
  const target = path.join(directory, 'local.env')
  const settings = { GUGU_SITE_ORIGIN: '', GUGU_RELAY_URL: '', VITE_GUGU_RELAY_URL: '' }
  if (existsSync(target)) {
    if (lstatSync(target).isSymbolicLink()) throw new Error('Refusing to replace a symlinked client configuration')
    const backup = target + '.backup-' + Date.now()
    copyFileSync(target, backup)
    chmodSync(backup, 0o600)
    const previous = readFileSync(target, 'utf8')
    // A document endpoint receives the user's sign-in token. Never carry it over to another backend.
    const sameBackend = parseEnv(previous).VITE_SUPABASE_URL === publicUrl
    for (const line of previous.split(/\r?\n/)) {
      const key = line.split('=', 1)[0]
      if ((Object.hasOwn(settings, key) || key === 'GUGU_SERVER_DOWNLOAD_BASE' || (sameBackend && key === 'VITE_GUGU_FILES_URL')) && line.includes('=')) settings[key] = line.slice(key.length + 1)
    }
  }
  const values = {
    GUGU_SUPABASE_URL: publicUrl, VITE_SUPABASE_URL: publicUrl,
    GUGU_SUPABASE_ANON_KEY: anon, VITE_SUPABASE_ANON_KEY: anon,
    ...settings,
  }
  const temporary = target + '.new-' + Date.now()
  writeFileSync(temporary, Object.entries(values).map(([key, value]) => key + '=' + value).join('\n') + '\n', { mode: 0o600, flag: 'wx' })
  renameSync(temporary, target)
  console.log('Client .envs/local.env written with public connection values.')
}

// Only public values: the service-role key and database secrets stay on the server.
export function printConnection(publicUrl, publicKey) {
  console.log('\nEnter this server address in the Gugu client: ' + publicUrl)
  console.log('Public key, only for building your own client: ' + publicKey)
}
