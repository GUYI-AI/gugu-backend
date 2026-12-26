import { readFileSync } from 'node:fs'
import { installCloud } from '../../../scripts/setup-cloud.mjs'
import { sendCode } from './mail.mjs'
import { createInstaller } from './server.mjs'
import { checkServer, createSupabase } from './supabase.mjs'

const setting = (name) => { const value = process.env[name]; if (!value) throw new Error('Set ' + name); return value }
const origin = new URL(setting('INSTALLER_ORIGIN')).origin
// A file, never a variable: the Supabase CLI inherits this process's environment.
const clientSecret = readFileSync(setting('SUPABASE_OAUTH_CLIENT_SECRET_FILE'), 'utf8').trim()
const supabase = createSupabase({ clientId: setting('SUPABASE_OAUTH_CLIENT_ID'), clientSecret, redirectUri: origin + '/oauth/callback' })
// The whole log: no address, project number, email or error text goes in.
const log = (event, facts = {}) => console.log(JSON.stringify({ at: new Date().toISOString(), event, ...facts }))

const installer = createInstaller({ origin, supabase, install: installCloud, check: checkServer, sendCode, log })
installer.server.listen(Number(process.env.PORT || 8787), '127.0.0.1', () => log('listening'))
for (const signal of ['SIGTERM', 'SIGINT']) process.once(signal, () => { log('stopping'); installer.close().then(() => process.exit(0)) })
