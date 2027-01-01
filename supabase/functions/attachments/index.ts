// Community attachments: bytes in the project's Supabase Storage by default, or Alibaba Cloud OSS + CDN when every OSS
// variable is set (see ../_shared/attachment-storage-config.ts). With OSS, the file service hashes staged bytes
// (GUGU_FILES_INSPECT_URL / GUGU_FILES_INSPECT_SECRET). User/RLS and GC authorization are enforced below.
import { logErrorType } from '../_shared/log-error-type.ts'
import { createClient } from 'npm:@supabase/supabase-js@2.110.9'
import {
  type AttachmentsDeps,
  handleCommitRequest, handleFinish, handlePending,
  handlePlace,
  handleForward,
  handleShare,
  handleGc,
  auditUploadCopies,
  handleUpload,
  handleUploadComplete,
  handleUploadParts,
  handleUrls,
  principalOf,
  handleServiceFile,
  Refusal,
  SESSION_ATTACHMENTS_RETIRED,
} from '../_shared/attachments-core.ts'

import type { BucketReads } from '../_shared/attachment-object-storage.ts'
import { attachmentObjects, storageSigner } from '../_shared/attachment-store.ts'
import { type AttachmentStorageConfig, attachmentStorageConfig, StorageConfigError } from '../_shared/attachment-storage-config.ts'
import { handleUsageImport,handleStorageInventory,handleFileResolve,handleSignFor } from '../_shared/file-transfer-core.ts'
import { handleProjectFiles } from '../_shared/project-file-transfer-core.ts'
import { configureAttachmentGc } from '../_shared/attachment-gc-config.ts'
import { handleDocumentImport, WORKSPACE_TEXT_MAX_BYTES, workspaceTextKind } from '../_shared/document-import-core.ts'
import { documentTextResponse, workerDocumentLeaseKey, readDocumentLease } from '../_shared/legacy-document-lease.ts'
import { documentNowVia, documentsAsInstalled as documentsOf, filesServiceUrl, legacyDocumentLinkVia } from '../_shared/document-service.ts'
import { publishableKey, secretKey } from '../_shared/project-keys.ts'
import { serve } from '../_shared/serve.ts'

const env = (key: string): string => Deno.env.get(key)?.trim() ?? ''

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  // Chromium caps a cached preflight at 2 hours; without this header it re-asks every 5 seconds.
  'Access-Control-Max-Age': '7200',
}

// The bucket's own settings, read once a minute by this worker (a failed read is asked again).
const BUCKET_READS: BucketReads = new Map()

/** Without the document service, documents are read-only and read from their row (document-service.ts). */
const documentsAsInstalled = (deps: AttachmentsDeps) => documentsOf(deps, async () =>
  await createClient(env('SUPABASE_URL'), publishableKey(env), { auth: { persistSession: false, autoRefreshToken: false } }).rpc('capabilities'))

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { ...CORS, 'content-type': 'application/json', 'cache-control': 'no-store' } })
}

function log(stage: string, extra: Record<string, unknown> = {}): void {
  console.log(JSON.stringify({ fn: 'attachments', stage, ...extra }))
}

type RequestTiming = {
  startedAt: number
  route: string | null
  startupMs?: number
  principalMs?: number
  resolveStartedAt?: number
  resolveMs?: number
}

function elapsedMs(startedAt: number): number {
  return Math.round(performance.now() - startedAt)
}

// Only operation names handled here or by handleProjectFiles may reach the logger.
const LOGGED_ROUTES = new Set([
  'gc', 'gc-audit', 'gc-configure', 'gc-reclaim', 'gc-status',
  'document-import', 'document-text', 'storage-inventory', 'usage-import',
  'file-download', 'file-preview', 'file-resolve', 'file-upload-settle', 'sign-for',
  'session-commit', 'session-revoke', 'session-urls',
  'commit', 'finish', 'forward', 'pending', 'place', 'share', 'urls',
  'upload', 'upload-complete', 'upload-parts',
])

/** 两段一样长才比内容,逐字节异或:比较的时间不随第一个不同的位置变。 */
function sameSecret(a: string, b: string): boolean {
  const x = new TextEncoder().encode(a)
  const y = new TextEncoder().encode(b)
  if (x.length !== y.length || x.length === 0) return false
  let diff = 0
  for (let i = 0; i < x.length; i++) diff |= x[i]! ^ y[i]!
  return diff === 0
}

function depsFor(authorization: string, storage: AttachmentStorageConfig, timing: RequestTiming): AttachmentsDeps {
  const url = env('SUPABASE_URL')
  const asUser = createClient(url, publishableKey(env), {
    db: { schema: 'chat' },
    global: { headers: { Authorization: authorization } },
    auth: { persistSession: false, autoRefreshToken: false },
  })
  const asService = createClient(url, secretKey(env), { db: { schema: 'chat' }, auth: { persistSession: false } })
  const signStorage=storageSigner(asService,url,env,'public')
  const files = filesServiceUrl(env)
  const documentNow = documentNowVia(files, authorization)
  return {
    // @@@legacy-shim: a released client's link to a text document's text (`document-text` below).
    legacyDocumentLink: legacyDocumentLinkVia(env, async (fn, args) => await asService.rpc(fn, args)),
    documentReplacement: async (item, actor, body) => {
      const response = await fetch(`${files}/${item}/replace`, { method: 'POST',
        headers: { Authorization: authorization, 'X-Gugu-As-Agent': actor, 'content-type': 'application/json' },
        body: JSON.stringify(body), signal: AbortSignal.timeout(35_000) })
      const answer = await response.json()
      if (!response.ok) {
        // The file service's words for one refusal (a change since the writer read it) are the folder's own conflict code;
        // anything else keeps its status and says which it was, never one catch-all sentence.
        if (answer.error === 'version-conflict' || answer.error === 'content-changed') {
          throw new Refusal(409, 'version_conflict', 'The file changed after it was read; read it again and make the change on that',
            undefined, typeof answer.current_updated_at === 'string' ? { current_updated_at: answer.current_updated_at } : undefined)
        }
        throw new Refusal(response.status, answer.error ?? 'replacement_failed', `The file service could not replace the document (${answer.error ?? response.status})`)
      }
    },
    documentNow,
    documentText: async (item, asAgent) => (await documentNow(item, asAgent)).text,
    textFiles: { maxBytes: WORKSPACE_TEXT_MAX_BYTES, classify: (name, bytes, documentType = null) => workspaceTextKind(name, documentType, bytes) },
    objects: attachmentObjects(storage, { url, env, signStorage, bucketReads: BUCKET_READS }),
    fetch: (input, init) => fetch(input, init),
    userRpc: async (fn, args) => {
      const principalStartedAt = fn === 'attachments_principal' ? performance.now() : undefined
      const resolveStartedAt = fn === 'file_resolve_as'
        ? (timing.resolveStartedAt ??= performance.now())
        : undefined
      try {
        const { data, error, status } = await asUser.rpc(fn, args)
        return { data, error: error ? { message: error.message, hint: error.hint, code: error.code, details: error.details, status } : null }
      } finally {
        if (principalStartedAt !== undefined) timing.principalMs = elapsedMs(principalStartedAt)
        if (resolveStartedAt !== undefined) timing.resolveMs = elapsedMs(resolveStartedAt)
      }
    },
    serviceRpc: async (fn, args, signal) => {
      const query = asService.rpc(fn, args)
      const { data, error, status } = await (signal ? query.abortSignal(signal) : query)
      return { data, error: error ? { message: error.message, hint: error.hint, code: error.code, details: error.details, status } : null }
    },
    storageSignedUrl:signStorage,
    storageRemove: async (bucket, object) => {
      const { error } = await asService.storage.from(bucket).remove([object])
      if (error) throw new Error(`could not remove ${bucket}/${object}: ${error.message}`)
    },
    now: () => new Date(),
    uuid: () => crypto.randomUUID(),
    log,
  }
}

/**
 * @@@legacy-shim - GET document-text?t=<lease>: a text document's stored text for the released client its
 * file-download signed this link for (`legacy-document-lease.ts`). The lease is the only authority: no Authorization comes
 * with it, as none comes with a signed object link.
 */
async function documentText(request: Request): Promise<Response> {
  const asService = createClient(env('SUPABASE_URL'), secretKey(env), { db: { schema: 'chat' }, auth: { persistSession: false } })
  const key = await workerDocumentLeaseKey(async (fn, args) => await asService.rpc(fn, args))
  const lease = await readDocumentLease(key, new URL(request.url).searchParams.get('t') ?? '', Date.now())
  if (lease === 'invalid') return new Response('invalid', { status: 403 })
  if (lease === 'expired') return new Response('expired', { status: 403 })
  const { data, error } = await asService.from('workspace_items').select('kind,inline_text').eq('id', lease.item).maybeSingle()
  if (error) throw new Error(`could not read document ${lease.item}: ${error.message}`)
  return documentTextResponse(lease, data?.kind === 'document' ? data.inline_text ?? '' : null, request.headers.get('Range'))
}

async function handleRequest(request: Request, route: string, timing: RequestTiming): Promise<Response> {
  if (request.method === 'GET' && route === 'document-text') return documentText(request)
  if (request.method !== 'POST') return json({ error: 'invalid', message: 'POST only' }, 405)
  const missing = Object.entries({ SUPABASE_URL: env('SUPABASE_URL'), SUPABASE_ANON_KEY: publishableKey(env), SUPABASE_SERVICE_ROLE_KEY: secretKey(env) })
    .filter(([, value]) => !value).map(([name]) => name)
  if (missing.length) {
    log('not_configured', { missing })
    return json({ error: 'not_configured', message: `attachments storage is not configured: ${missing.join(', ')}` }, 503)
  }
  let storage: AttachmentStorageConfig
  try {
    storage = attachmentStorageConfig(env)
  } catch (error) {
    if (!(error instanceof StorageConfigError)) throw error
    log('not_configured', { missing: error.missing })
    return json({ error: 'not_configured', message: error.message }, 503)
  }
  const authorization = request.headers.get('Authorization') ?? ''
  try {
    const deps = depsFor(authorization, storage, timing)
    timing.startupMs = elapsedMs(timing.startedAt)
    if (route === 'gc-configure' || route === 'gc-status' || route === 'gc-reclaim') {
      if (!sameSecret(authorization.replace(/^Bearer\s+/i, ''), env('SUPABASE_SERVICE_ROLE_KEY'))) {
        return json({ error: 'denied', message: 'GC configuration is restricted to the service' }, 401)
      }
      if (route === 'gc-reclaim') {
        // Ends only a lease expired for more than 900 seconds; a younger one is left as it is (#423).
        if (request.method !== 'POST') return json({ error: 'invalid', message: 'POST required' }, 405)
        const { data, error } = await deps.serviceRpc('file_blob_gc_run_reclaim', {})
        if (error) throw new Refusal(500, 'failed', 'Attachment GC reclaim is unavailable')
        return json(data)
      }
      if (route === 'gc-configure') {
        return json({ gc: await configureAttachmentGc(deps.serviceRpc, env('SUPABASE_URL'), await request.json()) })
      }
      const { data, error } = await deps.serviceRpc('file_blob_gc_control_status', {})
      if (error) throw new Refusal(500, 'failed', 'Attachment GC status is unavailable')
      return json({ gc: data })
    }
    if (route === 'usage-import'||route==='storage-inventory'||route==='document-import') {
      if (!sameSecret(authorization.replace(/^Bearer\s+/i,''),env('SUPABASE_SERVICE_ROLE_KEY'))) {
        return json({error:'denied',message:'Usage ingestion is restricted to the service'},401)
      }
      const body=await request.json()
      if (route==='document-import') return json(await handleDocumentImport(deps,body))
      return json(await (route==='usage-import'?handleUsageImport(deps.serviceRpc,body):handleStorageInventory(deps.serviceRpc,body)))
    }
    if (route === 'sign-for') {
      // A download link for one stored object, booked to the account the server names (handleSignFor).
      if (!sameSecret(authorization.replace(/^Bearer\s+/i, ''), env('SUPABASE_SERVICE_ROLE_KEY'))) {
        return json({ error: 'denied', message: 'Signing for an account is restricted to the service' }, 401)
      }
      return json(await handleSignFor(deps, await request.json().catch(() => null)))
    }
    if (route === 'gc-audit') {
      if (!sameSecret(authorization.replace(/^Bearer\s+/i, ''), env('SUPABASE_SERVICE_ROLE_KEY'))) {
        return json({ error: 'denied', message: 'gc-audit is restricted to the service' }, 401)
      }
      const body = (await request.json().catch(() => ({}))) as { after?: unknown; limit?: unknown }
      return json(await auditUploadCopies(deps, typeof body.after === 'string' ? body.after : null, Number(body.limit) || 200))
    }
    if (route === 'gc') {
      // The database's call carries the key in its Vault (chat.file_blob_gc_kick); no API key opens this route.
      const { data: key, error } = await deps.serviceRpc('file_blob_gc_key', {})
      if (error) throw new Refusal(500, 'failed', 'Could not read the attachment GC key')
      if (!sameSecret(authorization.replace(/^Bearer\s+/i, ''), String(key ?? ''))) {
        return json({ error: 'denied', message: 'gc is the server\'s own job' }, 401)
      }
      let stagingDeleted = 0
      const result = await handleGc(deps, 'kick', async (remaining, guard) => {
        // Community Storage also lists its staging prefix, which catches copies the ledger no longer names.
        if (storage.kind === 'oss') return
        const service = createClient(env('SUPABASE_URL'), secretKey(env), { db: { schema: 'chat' }, auth: { persistSession: false } })
        const { data: expired, error } = await service.rpc('attachment_expired_staging', { p_bucket: storage.bucket })
        if (error) throw new Error('Could not list expired staging uploads')
        for (const row of ((expired ?? []) as Array<{ name: string }>).slice(0, remaining)) {
          await guard()
          const { error } = await service.storage.from(storage.bucket).remove([row.name])
          if (error) throw new Error('Could not remove expired staging uploads')
          stagingDeleted++
        }
      })
      return json({ ...result, staging_deleted: stagingDeleted })
    }
    if ((route === 'upload' || route === 'place') && sameSecret(authorization.replace(/^Bearer\s+/i, ''), env('SUPABASE_SERVICE_ROLE_KEY'))) {
      // The same answers as the signed-in routes below: the upload plan, and the placed file as `item`.
      await documentsAsInstalled(deps)
      const answer = await handleServiceFile(deps, route, (await request.json().catch(() => ({}))) as Record<string, unknown>)
      return json(route === 'place' ? { item: answer } : answer)
    }
    // PostgREST checks the JWT's signature and expiry; the RPC checks that its session still exists and the account is
    // neither banned nor deleted. That is what Auth's getUser answered, without a second server round trip per call.
    const who = { user: { id: await principalOf(deps.userRpc, authorization) } }
    await documentsAsInstalled(deps)
    const body = (await request.json().catch(() => ({}))) as Record<string, unknown>
    if(route.startsWith('file-')&&route!=='file-resolve') return json(await handleProjectFiles(deps,who.user.id,route,body))
    switch (route) {
      case 'file-resolve':
        return json(await handleFileResolve(deps,who.user.id,body))
      case 'upload':
        return json(await handleUpload(deps, who.user.id,body))
      case 'upload-parts':
        return json(await handleUploadParts(deps, who.user.id, body))
      case 'upload-complete':
        return json(await handleUploadComplete(deps, who.user.id, body))
      case 'session-commit':
      case 'session-revoke':
      case 'session-urls':
        throw new Refusal(410, 'gone', SESSION_ATTACHMENTS_RETIRED)
      case 'commit':
        return json(await handleCommitRequest(deps, who.user.id, body))
      case 'finish':
        return json(await handleFinish(deps, who.user.id, body))
      case 'pending':
        return json(await handlePending(deps))
      case 'place':
        return json({ item: await handlePlace(deps, who.user.id, body) })
      case 'forward':
        return json(await handleForward(deps, who.user.id, body))
      case 'share':
        return json(await handleShare(deps, who.user.id, body))
      case 'urls':
        return json(await handleUrls(deps, who.user.id, body))
      default:
        return json({ error: 'invalid', message: `no route ${route}` }, 404)
    }
  } catch (error) {
    if (error instanceof Refusal) {
      return json({ error: error.code, message: error.message, ...(error.details ? { details: error.details } : {}), ...error.extra }, error.status)
    }
    log('failed', { route: timing.route, error_type: logErrorType(error) })
    return json({ error: 'failed', message: 'attachments failed; try again' }, 500)
  }
}

serve('default', async (request) => {
  if (request.method === 'OPTIONS') return new Response('ok', { headers: CORS })
  // The handler clock starts after Edge worker initialization and import loading.
  const startedAt = performance.now()
  const route = new URL(request.url).pathname.split('/').filter(Boolean).at(-1) ?? ''
  const timing: RequestTiming = { startedAt, route: LOGGED_ROUTES.has(route) ? route : null }
  try {
    return await handleRequest(request, route, timing)
  } finally {
    const totalMs = elapsedMs(timing.startedAt)
    // A batch runs its resolve RPCs in parallel. Record the window through the last
    // settlement observed here, even if a failing batch leaves other RPCs in flight.
    log('request_timing', {
      request_id: crypto.randomUUID(),
      route: timing.route,
      startup_ms: timing.startupMs ?? null,
      attachments_principal_ms: timing.principalMs ?? null,
      file_resolve_as_ms: timing.resolveMs ?? null,
      total_ms: totalMs,
    })
  }
})
