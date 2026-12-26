import path from 'node:path'
import { parseArgs } from 'node:util'
import { checkClientDir, printConnection, writeClientConfig } from './setup-common.mjs'
import { installCloud } from './setup-cloud.mjs'

const { values } = parseArgs({
  options: { 'project-ref': { type: 'string' }, 'client-dir': { type: 'string' } },
})
const ref = values['project-ref'] || process.env.SUPABASE_PROJECT_REF
const token = process.env.SUPABASE_ACCESS_TOKEN
if (!ref || !/^[a-z0-9-]{8,64}$/.test(ref)) throw new Error('Set SUPABASE_PROJECT_REF to your dedicated empty project')
if (!token) throw new Error('Set SUPABASE_ACCESS_TOKEN locally; never paste it into chat or commit it')
const clientDir = values['client-dir'] ? path.resolve(values['client-dir']) : null
checkClientDir(clientDir)

const { publicUrl, anon } = await installCloud({ ref, token })
writeClientConfig(clientDir, publicUrl, anon)
console.log('Database and functions configured.' + (clientDir ? ' Use GUGU_DB_TARGET=local to start the client from source.' : ''))
printConnection(publicUrl, anon)
