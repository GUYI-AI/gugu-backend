// The Bot API for group bots, modelled on https://core.telegram.org/bots/api.
// See handler.ts for the routes, files.ts for a file read (the member's, as the bot), download.ts for what it reads with, and
// upload.ts for sendDocument's store.
//
// verify_jwt = false: a bot has no gugu login. Its token is its credential, in the path or, behind the host's nginx, in
// a header (handler.ts); chat.bot_api_call (service_role only) resolves it. This function logs the method and outcome,
// never the path.
import { createClient } from 'npm:@supabase/supabase-js@2.110.9'
import type { BucketReads } from '../_shared/attachment-object-storage.ts'
import { attachmentStorageConfig } from '../_shared/attachment-storage-config.ts'
import { attachmentObjects, storageSigner } from '../_shared/attachment-store.ts'
import { Refusal as MemberRefusal } from '../_shared/attachments-core.ts'
import { WORKSPACE_TEXT_MAX_BYTES, workspaceTextKind } from '../_shared/document-import-core.ts'
import { publishableKey, secretKey } from '../_shared/project-keys.ts'
import { botFiles } from './download.ts'
import { type Envelope, handleBotApiRequest, RpcError, rpcCall } from './handler.ts'
import { botWaits } from './updates.ts'
import { botUpload } from './upload.ts'
import { serve } from '../_shared/serve.ts'

function env(name: string): string {
  const value = Deno.env.get(name)
  if (!value) throw new Error(`${name} is not configured`)
  return value
}
const optional = (name: string) => Deno.env.get(name)?.trim() ?? ''
const BUCKET_READS: BucketReads = new Map()

const connect = () => createClient(env('SUPABASE_URL'), secretKey(optional), {
  db: { schema: 'chat' }, auth: { persistSession: false, autoRefreshToken: false },
})
let service: ReturnType<typeof connect> | null = null
const client = () => (service ??= connect())

const call = rpcCall((fn, args) => client().rpc(fn, args))
const serviceRpc = async (fn: string, args: Record<string, unknown>) => {
  const { data, error } = await client().rpc(fn, args)
  return { data, error: error ? { message: error.message, hint: error.hint, code: error.code, details: error.details } : null }
}
const files = botFiles({ service: { get storage() { return client().storage } }, serviceRpc, url: env('SUPABASE_URL'),
  env: optional, bucketReads: BUCKET_READS, fetch: (url) => fetch(url),
  capabilities: async () => await createClient(env('SUPABASE_URL'), publishableKey(optional),
    { auth: { persistSession: false, autoRefreshToken: false } }).rpc('capabilities') })
// The same store and text classifier the attachments function uses (attachment-store.ts, its textFiles).
const upload = botUpload({
  serviceRpc,
  objects: () => attachmentObjects(attachmentStorageConfig(optional), { url: env('SUPABASE_URL'), env: optional,
    signStorage: storageSigner({ get storage() { return client().storage } }, env('SUPABASE_URL'), optional, 'internal'), bucketReads: BUCKET_READS }),
  textFiles: { maxBytes: WORKSPACE_TEXT_MAX_BYTES, classify: (name, bytes, documentType = null) => workspaceTextKind(name, documentType, bytes) },
})

const waits = botWaits(client)

const pending = async (botId: string) => {
  const { data, error } = await client().rpc('bot_api_pending', { p_bot_number: botId })
  if (error) throw new RpcError(error.code, error.hint)
  return data === true
}

const hooks = async (userId: string, url?: string) => {
  const { data, error } = await client().rpc('bot_api_wake_hook', { p_bot: userId, p_url: url ?? null })
  if (error) throw new RpcError(error.code, error.hint)
  return data as Envelope
}

const log = (event: Record<string, string | number>) => console.log(JSON.stringify(event))

serve('default', async (request) => {
  try {
    return await handleBotApiRequest(request, call, files, log, upload, waits, pending, hooks)
  } catch (error) {
    // A database failure names its code (in the error's name) and HINT, never its message.
    log({ fn: 'bot-api', outcome: 'error', reason: error instanceof Error ? error.name : 'unknown',
      ...(error instanceof RpcError && error.hint ? { hint: error.hint } : {}),
      ...(error instanceof MemberRefusal && error.dbCode ? { db_code: error.dbCode } : {}) })
    return new Response(JSON.stringify({ ok: false, error_code: 500, description: 'Internal Server Error' }), {
      status: 500, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
    })
  }
})
