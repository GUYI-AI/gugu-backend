// attachments 函数的逻辑(库那一半在
// 20261016104500_file_blobs、20261016105500_message_file_refs)。依赖从外面传进来(OSS 配置、fetch、
// 以调用者身份和以 service_role 调库、Supabase 存储),所以单元测试在 Node 里用假的 OSS 和库跑同一份代码。
//
//   POST upload   → A quota-scoped immutable staging upload permit with provider-enforced size and lifetime bounds.
//                   With sha256: a permit straight to the uploader's final object u/<account>/<sha256> (direct/ key), or
//                   none when the account already stores those bytes; finish then HEADs it and reads only its head.
//   commit, forward and share take one file, or `files`: one send of up to 10, whose rows chat.attachment_send writes in one
//   transaction (a reader receives the send together).
//   POST commit   → With sha256: declare the pending file and its keep, then its message is sent before the bytes.
//                   Without sha256: hash, promote and register staged bytes before its message.
//   POST finish   → Hash and promote bytes, settle the declaration with its receipt/quota and declared keep atomically.
//                   Staging stays immutable until permit cleanup; declared settle includes registration in its transaction.
//   POST forward  → 以调用者的身份转发(attachment_forward)。
//   POST share    → 群文件夹里的文件按引用发(attachment_share):同群就是它本身,别的群是一个新文件。
//   POST urls     → 以调用者的身份 file_urls_as(条目的某一版,或悄悄话附件那条消息),再签:OSS 的走 CDN 鉴权 A(图片另给缩略图链接),老对象走存储的签名链接。
//   POST gc       → 只认 service_role(pg_cron + pg_net 每 10 分钟叫一次):领一批该回收的,删对象、清 CDN、报完成 / 失败。

import { ossObjectStorage } from './attachment-object-storage.ts'
import { logDbCode } from './log-db-code.ts'
import { type AttachmentObjectStorage, type MultipartStorage, ObjectStorageError, type InspectedObject } from './object-storage.ts'
import { type Inspector, inspectFileStream } from './file-inspection.ts'
import { objectHeaders, sniff } from './blob-sniff.ts'
import { fileRef, handleFileDownload } from './file-transfer-core.ts'
import {
  CDN_SIGN_TTL_SECONDS,
  type CdnConfig,
  type FetchLike,
  IMMUTABLE,
  type OssConfig,
} from './oss.ts'

export interface DbError {
  message: string
  hint?: string | null
  code?: string | null
  details?: string | null
  /** The HTTP status PostgREST answered with; 0 when the request never reached it. */
  status?: number
}
export type Rpc = (fn: string, args: Record<string, unknown>, signal?: AbortSignal) => Promise<{ data: unknown; error: DbError | null }>

export interface AttachmentsDeps {
  /** The same classifier used for local files and App data, pinned by the Edge entry point. */
  textFiles: {
    maxBytes: number
    /** `documentType`: the type of the document these bytes replace, for one whose name has no text suffix. */
    classify(name: string, bytes: Uint8Array, documentType?: string | null):
      { kind: 'document'; text: string; contentType: string } | { kind: 'file'; why: string }
  }
  objects?: AttachmentObjectStorage
  oss?: OssConfig
  cdn?: CdnConfig
  /** With oss/cdn: who reads staged bytes (the file service). */
  inspector?: Inspector
  fetch: FetchLike
  /** 以调用者自己的令牌调 chat 里的函数(群规、成员、RLS 全照调用者)。 */
  userRpc: Rpc
  /** 以 service_role 调(登记上传、领回收任务)。 */
  serviceRpc: Rpc
  /** 老对象(Supabase 存储里的 workspace / chat-media 桶):签名链接(本栈公网域上的,客户端拿得到)、删除。 */
  storageSignedUrl(bucket: string, object: string, seconds: number, trafficBits?:number): Promise<string>
  storageRemove(bucket: string, object: string): Promise<void>
  now(): Date
  uuid(): string
  log(stage: string, extra?: Record<string, unknown>): void
  /** 撞上正在回收的 blob 时,重试之间等多久(测试里给 0)。 */
  retryDelayMs?: number
  // The document service: present only where the installation names the `collab_files` capability. Without it documents
  // are read-only: their text is the folder row's, and replacing one is refused as `unavailable`.
  /** Drain/finish an inspected incoming replacement, using the original caller's authorization. */
  documentReplacement?(item: string, actor: string, body: { key: string; expected: number | null; expected_at?: string; finish: boolean }): Promise<void>
  /** A text document's text as it is now, from the file service with the caller's authorization (`asAgent`: as their agent). */
  documentText?(item: string, asAgent: string | null): Promise<string>
  /** A text document as it is now: pending edits stored, then its text and the moment it last changed. */
  documentNow?(item: string, asAgent: string | null): Promise<{ text: string; updatedAt: string }>
  /**
   * @@@legacy-shim - a signed link to a text document's text while it is this sha256, for a client that
   * reads every file from a link (`legacy-document-lease.ts`).
   */
  legacyDocumentLink?(item: string, sha256: string): Promise<{ url: string; expiresAt: string }>
}

/** What reading a file needs (file-transfer-core's resolve and download): a member's attachments function, or bot-api for a
 * group bot, whose calls are the bot's (bot-api/files.ts). */
export type FileReadDeps = Pick<AttachmentsDeps, 'userRpc' | 'serviceRpc' | 'storageSignedUrl' | 'objects' | 'oss' | 'cdn' | 'inspector' |
  'fetch' | 'documentNow' | 'legacyDocumentLink'>

export function objectStorage(deps: Pick<AttachmentsDeps, 'objects' | 'oss' | 'cdn' | 'inspector' | 'fetch'>): AttachmentObjectStorage {
  if (deps.objects) return deps.objects
  if (!deps.oss || !deps.cdn || !deps.inspector) throw new Error('Attachment object storage is not configured')
  return ossObjectStorage({ oss: deps.oss, cdn: deps.cdn, fetch: deps.fetch, inspector: deps.inspector })
}

/** 说给调用者听的拒绝:HTTP 状态 + 机读的 code + 一句话。 */
export class Refusal extends Error {
  dbCode?: string
  /** `extra`: more top-level fields of the refusal's JSON answer. */
  constructor(readonly status: number, readonly code: string, message: string, readonly details?: string,
    readonly extra?: Record<string, unknown>) {
    super(message)
  }
}

// A provider can return 503 while the deployment settings are valid. Preserve only explicit configuration refusals.
export function storageUnavailable(error: ObjectStorageError) {
  return error.code === 'not_configured'
    ? new Refusal(503, 'not_configured', error.message)
    : new Refusal(503, 'unavailable', 'Object storage is temporarily unavailable')
}

/**
 * Every refusal for size (413 too_large) names the limit it hit as `limit_bytes` when it knows it: the database's
 * (DETAIL, 20261219184000) and object storage's (ObjectStorageError.limitBytes) alike, so a client shows the number.
 */
export function tooLarge(message: string, limitBytes?: number | null) {
  return new Refusal(413, 'too_large', message, undefined,
    Number.isSafeInteger(limitBytes) && limitBytes! > 0 ? { limit_bytes: limitBytes } : undefined)
}

const STAGING = /^(?:staging|direct)\/([^/]+)\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const SHA256 = /^[0-9a-f]{64}$/
const MIME = /^[a-z0-9][a-z0-9!#$&^_.+-]{0,63}\/[a-z0-9][a-z0-9!#$&^_.+-]{0,127}$/

// What a deployment's own content rules refuse a write with (HINT, 42501; the rules are not part of this repository).
// Permanent for the request as sent: a 500 would be taken for an outage and sent again and again.
export const CONTENT_RULE_HINTS = ['account_restricted', 'content_rejected', 'group_unavailable', 'friendship_unavailable']

/**
 * 库的拒绝按 HINT 认:状态码和 code。群文件夹自己的拒绝(workspace_* 那一套,20261016012659 / 20261017194409)照它的 HINT
 * 原样作 code、400 —— 客户端认的正是这一套(gugu app-files-core 的 FOLDER_CODES);认不出的(包括群规、RLS)照原话、
 * 500 以外按 400 / 403 分。
 */
export function refusalFromDb(error: DbError): Refusal {
  if (error.hint?.startsWith('file_transfer_')) {
    const code=error.hint.slice('file_transfer_'.length)
    // Another open permit writes the same object: DETAIL is when to ask again.
    if (code==='upload_in_progress') return new Refusal(409,code,error.message,undefined,{retry_after:isoTime(error.details??'')})
    // Over a size limit: DETAIL is that limit in bytes (20261219184000).
    if (code==='too_large') return tooLarge(error.message,/^\d+$/.test(error.details??'')?Number(error.details):null)
    const status=code==='invalid'?400:code.endsWith('_full')||code==='rate_limited'?429:code==='denied'?403:code==='not_found'?404:code==='expired'?410:
      ['not_configured','inventory_required','paused','unavailable'].includes(code)?503:409
    return new Refusal(status, code, error.message, code === 'not_configured' ? error.hint : undefined)
  }
  const byHint: Record<string, [number, string]> = {
    assistant_retired: [403, 'assistant_retired'],
    attachment_upload_not_found: [404, 'upload_not_found'],
    attachment_upload_used: [409, 'upload_used'],
    attachment_source_not_found: [404, 'source_not_found'],
    attachment_source_gone: [410, 'source_gone'],
    file_blob_deleting: [503, 'retry'],
    message_file_not_here: [400, 'invalid'],
    message_file_envelope: [400, 'invalid'],
    message_file_fixed: [400, 'invalid'],
    file_place_invalid: [400, 'invalid'],
    attachment_forward_needs_bytes: [400, 'needs_bytes'],
    workspace_version_conflict: [409, 'version_conflict'],
    file_read_only: [409, 'read_only'],
    file_read_only_fixed: [400, 'invalid'],
  }
  // #2383: a recipient that never sat in the chat. A permanent refusal (400, never retried); details carries
  // the offending ids from the database, comma-separated, so the caller can name them.
  if (error.hint === 'recipient_not_member') {
    return new Refusal(400, 'recipient_not_member', error.message, error.details ?? undefined)
  }
  // An agent's group or topic file that names no one (20261220120000): a permanent refusal whose words tell the agent what
  // to pass, given as the database says them.
  if (error.hint === 'recipients_required') return new Refusal(400, 'recipients_required', error.message)
  // A text document copied elsewhere needs its current text (DETAIL: the document): read here and asked again (sendRows).
  if (error.hint === 'attachment_snapshot_text_needed') return new Refusal(409, 'needs_text', error.message, error.details ?? undefined)
  // A file kept on a device with no readable cloud copy (DETAIL: the file): the caller has its device upload it, as a
  // reader does (file_upload_request), and asks again.
  if (error.hint === 'file_upload_needed') return new Refusal(409, 'upload_needed', error.message, error.details ?? undefined)
  // A conflict on updated_at says what it is now (DETAIL): the writer reads again, or names that stamp once it has seen it.
  if (error.hint === 'workspace_version_conflict' && /^\d{4}-\d{2}-\d{2}T/.test(error.details ?? '')) {
    return new Refusal(409, 'version_conflict', error.message, undefined, { current_updated_at: error.details })
  }
  const hit = error.hint ? byHint[error.hint] : undefined
  if (hit) return new Refusal(hit[0], hit[1], error.message)
  if (error.hint && CONTENT_RULE_HINTS.includes(error.hint)) return new Refusal(403, error.hint, error.message)
  // A folder rule's refusal says which statement refused, as JSON in DETAIL: passed on for the client to show.
  if (error.hint?.startsWith('workspace_')) return new Refusal(400, error.hint, error.message, error.details ?? undefined)
  // A refusal the database makes on purpose: a reader outside the chat, acting as someone else, a row RLS refuses. A grant
  // the installation lacks ("permission denied for function / table / schema …", 42501) is not one: it falls through to
  // the 500 below, whose code call() records, rather than telling the caller it may not.
  if (/not a chat you are a member of|Not allowed to act as|row-level security/i.test(error.message)) {
    return new Refusal(403, 'denied', error.message)
  }
  if (error.code === 'PT429') return new Refusal(429, 'rate_limited', error.message)
  if (error.code === '23505' || error.code === 'check_violation' || error.code === '23514') return new Refusal(400, 'invalid', error.message)
  return new Refusal(500, 'failed', error.message)
}

/** A Postgres timestamptz text ('2026-11-20 14:00:00.123+00') as ISO 8601; anything unparsed as given. */
function isoTime(text: string) {
  const at = new Date(text.replace(' ', 'T').replace(/([+-]\d\d)$/, '$1:00'))
  return Number.isNaN(at.getTime()) ? text : at.toISOString()
}

/** The role a bearer token claims, unverified: only to skip asking the database about a request that names no user. */
function claimedRole(authorization: string): string | null {
  const payload = authorization.replace(/^Bearer\s+/i, '').split('.')[1]
  if (!payload) return null
  try {
    const role = JSON.parse(atob(payload.replace(/-/g, '+').replace(/_/g, '/'))).role
    return typeof role === 'string' ? role : null
  } catch { return null }
}

/**
 * Who is calling (chat.attachments_principal): the id, or the refusal to answer with. A request without a signed-in user's
 * token (none, or the anon key) is refused here, without a database call. Otherwise only PostgREST's 401 (bad or expired
 * token) and a null principal (deleted, banned, session gone) mean signed out; anything else is the service failing.
 */
export async function principalOf(rpc: Rpc, authorization: string): Promise<string> {
  if (claimedRole(authorization) !== 'authenticated') throw new Refusal(401, 'denied', 'sign in first')
  const { data, error } = await rpc('attachments_principal', {})
  if (error && error.status !== 401) throw new Refusal(503, 'unavailable', 'could not check your sign-in; try again')
  if (error || typeof data !== 'string') throw new Refusal(401, 'denied', 'sign in first')
  return data
}

export async function call(rpc: Rpc, fn: string, args: Record<string, unknown>): Promise<unknown> {
  const { data, error } = await rpc(fn, args)
  if (error) {
    const refusal = refusalFromDb(error)
    refusal.dbCode = logDbCode(error).db_code
    throw refusal
  }
  return data
}

/**
 * Writes a file into the folder: `fn` with `args`, or `write` when the call that writes it is another (a send writes its
 * files with chat.attachment_send). Replacing a live document is bracketed by its file service.
 */
async function writeFile(deps: AttachmentsDeps, fn: string, args: Record<string, unknown>, verifyReplacement?: () => Promise<void>,
  write: () => Promise<unknown> = () => call(deps.userRpc, fn, args)) {
  const item = args.p_item_id as string | undefined
  const actor = (args.p_sender_user_id ?? args.p_as_user_id) as string
  const entry = item ? await call(deps.userRpc, 'workspace_get_as', { p_item_id: item, p_as_user_id: actor }) as { kind: string }[] : []
  if (entry[0]?.kind !== 'document') return await write()
  if (!deps.documentReplacement) throw new Refusal(503, 'unavailable', 'This installation has no document service: documents are read-only')
  // Replacing a live document needs its inspected text, unlike a new attachment
  // whose message may precede its bytes. Do not race the independent finish.
  await verifyReplacement?.()
  const body = { key: args.p_staging_key as string, expected: (args.p_expected_version as number | null) ?? null,
    ...(args.p_expected_updated_at != null ? { expected_at: args.p_expected_updated_at as string } : {}), finish: false }
  await deps.documentReplacement!(item!, actor, body)
  try { return await write() }
  finally { await deps.documentReplacement!(item!, actor, { ...body, finish: true }).catch(() => deps.log('replacement_finish_failed', { item })) }
}

/**
 * What bytes landing on an existing file are read as (a replacement, or a device's upload of the file it keeps): that
 * file's own name, and a live document's own type, since an old document's name may have no text suffix. The request's
 * name is not asked: `place` sends none, and a sender's may say something else.
 */
export async function replacedFile(deps: AttachmentsDeps, itemId: string, as: string): Promise<{ name: string; documentType: string | null } | null> {
  const [item] = await call(deps.userRpc, 'workspace_get_as', { p_item_id: itemId, p_as_user_id: as }) as { kind: string; filename: string; content_type: string }[]
  return item ? { name: item.filename, documentType: item.kind === 'document' ? item.content_type : null } : null
}

const str = (body: Record<string, unknown>, key: string, required = true): string | null => {
  const v = body[key]
  if (v === undefined || v === null || v === '') {
    if (required) throw new Refusal(400, 'invalid', `${key} is required`)
    return null
  }
  if (typeof v !== 'string') throw new Refusal(400, 'invalid', `${key} must be a string`)
  return v
}
const bool = (body: Record<string, unknown>, key: string) => {
  const v = body[key]
  if (v === undefined || v === null) return false
  if (typeof v !== 'boolean') throw new Refusal(400, 'invalid', `${key} must be true or false`)
  return v
}
const int = (body: Record<string, unknown>, key: string): number | null => {
  const v = body[key]
  if (v === undefined || v === null) return null
  if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < 1) throw new Refusal(400, 'invalid', `${key} must be a whole number from 1`)
  return v
}
/**
 * The moment a file's content last changed, as the writer read it (workspace_items.updated_at): kept as the exact string
 * given (to the microsecond; a JavaScript Date would drop them), only checked to be a time.
 */
const time = (body: Record<string, unknown>, key: string): string | null => {
  const v = body[key]
  if (v === undefined || v === null) return null
  if (typeof v !== 'string' || !/^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(\.\d{1,6})?(Z|[+-]\d{2}(:?\d{2})?)$/.test(v)) {
    throw new Refusal(400, 'invalid', `${key} must be the updated_at the file was read at`)
  }
  return v
}
/** A replacement names the updated_at it read the file at; one naming nothing is refused before anything is written. */
const replacing = (body: Record<string, unknown>): { p_expected_updated_at: string } | { p_expected_version: number } => {
  const at = time(body, 'expected_updated_at')
  if (at != null) return { p_expected_updated_at: at }
  // @@@legacy-shim - a client released before one file = one object (20261203000000) names only the version it read; the
  // database applies that write without a lock. Dropped with the other legacy shims.
  const version = int(body, 'expected_version')
  if (version != null) return { p_expected_version: version }
  throw new Refusal(409, 'version_conflict', 'Download the file again before replacing it (先重新下载再替换): name the updated_at you read it at')
}
/** A list the database checks in full (messages_annotations_shape); here only that it is a list. */
const list = (body: Record<string, unknown>, key: string): unknown[] | null => {
  const v = body[key]
  if (v === undefined || v === null) return null
  if (!Array.isArray(v)) throw new Refusal(400, 'invalid', `${key} must be a list`)
  return v
}
const strings = (body: Record<string, unknown>, key: string): string[] => {
  const v = body[key]
  if (v === undefined || v === null) return []
  if (!Array.isArray(v) || v.some((x) => typeof x !== 'string')) throw new Refusal(400, 'invalid', `${key} must be a list of user ids`)
  return v as string[]
}
/** Recipients as given: no list stays NULL ("not given": a reply to your own message goes where it went), [] is no one. */
const recipients = (body: Record<string, unknown>): string[] | null => body.to_user_ids == null ? null : strings(body, 'to_user_ids')

// ── upload ───────────────────────────────────────────────────────────────────────
async function issueUpload(deps: AttachmentsDeps, userId: string, body: Record<string,unknown> = {}) {
  const id=str(body,'request_id',false)??deps.uuid()
  if (!UUID.test(id)) throw new Refusal(400,'invalid','request_id must be a uuid')
  const declared=int(body,'size_bytes')
  // Clients from before the budget release send an empty body; they cannot upload here, so tell their person to update.
  if (!declared) throw new Refusal(426,'client_outdated','Update Gugu to send files (this version does not declare the file size)')
  const chat=str(body,'chat_id',false),actor=str(body,'as',false)??userId
  const contentType=str(body,'content_type',false)
  const sha=str(body,'sha256',false)
  if (sha!==null&&!SHA256.test(sha)) throw new Refusal(400,'invalid','sha256 must be 64 lowercase hex digits')
  const prepared=await call(deps.userRpc,'file_managed_upload_prepare',{p_chat:chat,p_as:actor,p_bytes:declared,p_content_type:contentType}) as {
    max_bytes:number;permit_seconds:number
  }
  const store=objectStorage(deps)
  let bounds:{maxBytes:number;expiresSeconds:number}
  try { bounds=await store.uploadBounds(declared,Number(prepared.permit_seconds)) }
  catch(error) {
    if (error instanceof ObjectStorageError&&error.status===503) throw storageUnavailable(error)
    throw error
  }
  if (!Number.isSafeInteger(bounds.maxBytes)||bounds.maxBytes<declared||bounds.maxBytes>Number(prepared.max_bytes)
      ||bounds.expiresSeconds!==Number(prepared.permit_seconds)) {
    throw new Refusal(503,'not_configured','The upload provider size ceiling and lifetime must match deployment policy')
  }
  if (sha) return await issueDirect(deps,store,userId,body,{p_id:id,p_chat:chat,p_as:actor,p_bytes:declared,p_content_type:contentType,p_sha256:sha})
  const permit=await call(deps.userRpc,'file_managed_upload_as',{
    p_id:id,p_chat:chat,p_as:actor,p_bytes:bounds.maxBytes,p_content_type:contentType,
  }) as { staging_key:string; signed_at:string; expires_at:string; max_bytes:number }
  // A client that sends parts gets a multipart upload when the store signs parts and the file is more than one part:
  // a single part interrupted is sent again whole, so splitting it would change nothing.
  if (body.parts===true&&store.parts&&Number(permit.max_bytes)===declared&&declared>UPLOAD_PART_BYTES) {
    await openParts(deps,store.parts,userId,permit.staging_key)
    return { staging_key:permit.staging_key,max_bytes:declared,expires_at:permit.expires_at,
      parts:{ part_bytes:UPLOAD_PART_BYTES,count:Math.ceil(declared/UPLOAD_PART_BYTES) } }
  }
  return { staging_key:permit.staging_key,...await signUpload(store,permit.staging_key,permit,{maxBytes:Number(permit.max_bytes)}),
    max_bytes:Number(permit.max_bytes) }
}

async function signUpload(store: AttachmentObjectStorage, key: string, permit: { signed_at: string; expires_at: string },
  limits: { maxBytes: number; minBytes?: number }) {
  const seconds=(Date.parse(permit.expires_at)-Date.parse(permit.signed_at))/1000
  const form=await store.upload(key,new Date(permit.signed_at),{...limits,expiresSeconds:seconds})
    .catch(error => {
      if (error instanceof ObjectStorageError && error.status === 409 && error.code === 'upload_used')
        throw new Refusal(409, 'upload_used', error.message)
      throw new Refusal(502, 'failed', 'The storage provider could not sign the upload')
    })
  return { url:form.url,fields:form.fields,...(form.method?{method:form.method}:{}),
    ...(form.headers?{headers:form.headers}:{}),expires_at:form.expiresAt }
}

/**
 * Direct upload: the bytes go straight to the uploader's own final object `u/<account>/<sha256>`, exactly the declared size
 * and never overwriting. Bytes this account already stores need no upload (`stored`); the answer's `staging_key` is the
 * permit's logical key `direct/<account>/<id>`, and the object key never leaves the server.
 */
async function issueDirect(deps: AttachmentsDeps, store: AttachmentObjectStorage, userId: string, body: Record<string, unknown>,
  args: { p_id: string; p_chat: string | null; p_as: string; p_bytes: number; p_content_type: string | null; p_sha256: string }) {
  const permit=await call(deps.userRpc,'file_managed_upload_direct_as',args) as
    { status:'stored'|'upload'; staging_key:string; object_key:string; signed_at:string; expires_at:string }
  if (permit.status==='stored') return { status:'stored',staging_key:permit.staging_key }
  const size=args.p_bytes
  if (body.parts===true&&store.parts&&size>UPLOAD_PART_BYTES) {
    await openParts(deps,store.parts,userId,permit.staging_key,permit.object_key)
    return { status:'upload',staging_key:permit.staging_key,max_bytes:size,expires_at:permit.expires_at,
      parts:{ part_bytes:UPLOAD_PART_BYTES,count:Math.ceil(size/UPLOAD_PART_BYTES) } }
  }
  return { status:'upload',staging_key:permit.staging_key,
    ...await signUpload(store,permit.object_key,permit,{maxBytes:size,minBytes:size}),max_bytes:size }
}

export async function handleUpload(deps: AttachmentsDeps,userId:string,body:Record<string,unknown> = {}) {
  return await issueUpload(deps,userId,body)
}

// ── multipart upload ─────────────────────────────────────────────────────────────
/** Parts of a multipart upload; OSS takes 100 KB to 5 GB a part and at most 10000 parts (256 MiB is 32). */
export const UPLOAD_PART_BYTES=8*1024*1024
/** Parts signed per `upload-parts` answer: a few at a time, so a slow upload asks again with fresh signatures. */
const PARTS_PER_ANSWER=6
type PartsState={ upload_id:string|null; parts_done:number[] }

/**
 * The permit's multipart upload: the recorded one, or a new one. Of two concurrent openers the loser abandons its own.
 * The database knows it by the permit's key; the store by the object it writes (`object`: a direct permit's final object).
 */
async function openParts(deps:AttachmentsDeps,parts:MultipartStorage,userId:string,key:string,object=key) {
  const known=await call(deps.serviceRpc,'file_managed_upload_parts',{p_key:key,p_user:userId,p_upload_id:null,p_done:[]}) as PartsState
  if (known.upload_id) return known.upload_id
  const opened=await parts.open(object)
  const kept=await call(deps.serviceRpc,'file_managed_upload_parts',{p_key:key,p_user:userId,p_upload_id:opened,p_done:[]}) as PartsState
  if (kept.upload_id!==opened) await parts.abandon(object,opened)
  return kept.upload_id!
}

/** The caller's own multipart upload under a live permit: its parts, and the number and size of each. */
async function partsOf(deps:AttachmentsDeps,userId:string,body:Record<string,unknown>) {
  const key=stagingOf(body,userId)
  const parts=objectStorage(deps).parts
  if (!parts) throw new Refusal(400,'invalid','This storage uploads a file in one request')
  const permit=await call(deps.serviceRpc,'file_managed_upload_for',{p_key:key,p_user:userId}) as
    { max_bytes:number; blob_id:string|null; object_key?:string|null }
  if (permit.blob_id) throw new Refusal(410,'expired','This upload was already sent; start a new one')
  const size=Number(permit.max_bytes),count=Math.ceil(size/UPLOAD_PART_BYTES)
  const bytes=(n:number)=>n<count?UPLOAD_PART_BYTES:size-(count-1)*UPLOAD_PART_BYTES
  return { key,object:permit.object_key??key,parts,size,count,bytes }
}

/** Records the parts the client just sent and answers the parts still to send, signed. */
export async function handleUploadParts(deps:AttachmentsDeps,userId:string,body:Record<string,unknown>) {
  const { key,object,parts,count,bytes }=await partsOf(deps,userId,body)
  const done=body.done===undefined||body.done===null?[]:body.done
  if (!Array.isArray(done)||done.some(n=>!Number.isSafeInteger(n)||n<1||n>count)) throw new Refusal(400,'invalid',`done must be part numbers from 1 to ${count}`)
  const state=await call(deps.serviceRpc,'file_managed_upload_parts',{p_key:key,p_user:userId,p_upload_id:null,p_done:done}) as PartsState
  if (!state.upload_id) throw new Refusal(409,'upload_incomplete','This upload has no parts yet; ask upload for it again')
  const todo=Array.from({length:count},(_,i)=>i+1).filter(n=>!state.parts_done.includes(n)).slice(0,PARTS_PER_ANSWER)
  return { done:state.parts_done,todo:await parts.sign(object,state.upload_id,todo.map(n=>({n,bytes:bytes(n)}))) }
}

/**
 * Joins the parts into the permit's object once every part is reported. The object must be exactly the declared size;
 * otherwise a staging object is removed and the upload starts again. Asked again after success, it answers success again.
 * A direct permit's object that is already there (an earlier upload of the same bytes) counts when its size is right.
 */
export async function handleUploadComplete(deps:AttachmentsDeps,userId:string,body:Record<string,unknown>) {
  const { key,object,parts,size,count }=await partsOf(deps,userId,body)
  const state=await call(deps.serviceRpc,'file_managed_upload_parts',{p_key:key,p_user:userId,p_upload_id:null,p_done:[]}) as PartsState
  if (!state.upload_id) throw new Refusal(409,'upload_incomplete','This upload has no parts yet; ask upload for it again')
  const missing=Array.from({length:count},(_,i)=>i+1).filter(n=>!state.parts_done.includes(n))
  if (missing.length) throw new Refusal(409,'upload_incomplete',`Parts not sent yet: ${missing.join(', ')}`,missing.join(','))
  const joined=await parts.complete(object,state.upload_id).catch(async error => {
    if (object===key||!(error instanceof ObjectStorageError&&error.status===409)) throw error
    return (await objectStorage(deps).head(object,1))?.size ?? null
  })
  if (joined===size) return { staging_key:key,size_bytes:size }
  // A part reported but not sent, or bytes that are not this file (or the store gave up the upload after a day).
  // A direct object is not removed here: it may be bytes a blob already owns; abandoned, gc removes it if none does.
  if (joined!==null&&object===key) await objectStorage(deps).remove(key)
  await call(deps.serviceRpc,'file_managed_upload_parts_clear',{p_key:key,p_user:userId,p_upload_id:state.upload_id})
  throw new Refusal(409,'upload_changed',`The parts make ${joined ?? 0} bytes, not ${size}; upload the file again`)
}

// ── commit ───────────────────────────────────────────────────────────────────────
/** 存进 OSS 的那一行 blob:图片按文件头;不是图片的,客户端报的类型看着像 MIME 就记它(对象上一律当附件下载)。 */
function blobType(declared: string | null, bytes: Uint8Array) {
  const s = sniff(bytes)
  if (s.image) return s
  const d = (declared ?? '').toLowerCase().trim()
  return { ...s, contentType: MIME.test(d) && !d.startsWith('image/') ? d : 'application/octet-stream' }
}

// ── send ─────────────────────────────────────────────────────────────────────────
// Every file message is part of a send (gugu#2581, gugu#4903): `files`, 1 to SEND_MAX_FILES of them, or the request itself,
// a send of one (how released clients send). A send's rows are written in one transaction by chat.attachment_send, so a
// reader receives the whole send together; each file is prepared first, on its own (its permit, declaration, bytes).
const SEND_MAX_FILES = 10

/** The files of a request: its `files`, or the request itself. */
function filesOf(body: Record<string, unknown>): Record<string, unknown>[] {
  if (body.files === undefined) return [body]
  const files = body.files
  if (!Array.isArray(files) || !files.length || files.length > SEND_MAX_FILES
      || files.some(file => !file || typeof file !== 'object' || Array.isArray(file))) {
    throw new Refusal(400, 'invalid', `files is a list of 1 to ${SEND_MAX_FILES} files`)
  }
  return files as Record<string, unknown>[]
}

/** A read-only document's text: its folder row, read as `actor`. */
async function storedText(deps: AttachmentsDeps, item: string, actor: string): Promise<string> {
  const [entry] = await call(deps.userRpc, 'workspace_get_as', { p_item_id: item, p_as_user_id: actor }) as { inline_text: string | null }[]
  if (!entry) throw new Refusal(404, 'not_found', 'The text document is gone')
  if (entry.inline_text === null) throw new Error(`document ${item} has no stored text`)
  return entry.inline_text
}

/**
 * Writes one send's rows (chat.attachment_send; `entries` are the called functions' own arguments). A text document copied
 * into another chat becomes a new document holding its current text: the database names the document once (needs_text),
 * its text is read as the sender (from the file service where there is one), and the send is written again with it.
 */
async function sendRows(deps: AttachmentsDeps, userId: string, entries: Record<string, unknown>[]): Promise<unknown[]> {
  const sender = entries[0]!.p_sender_user_id as string
  const texts: Record<string, string> = {}
  for (;;) {
    try {
      return await call(deps.userRpc, 'attachment_send', { p_files: entries, p_texts: texts }) as unknown[]
    } catch (error) {
      if (!(error instanceof Refusal && error.code === 'needs_text' && error.details) || error.details in texts) throw error
      texts[error.details] = deps.documentText
        ? await deps.documentText(error.details, sender === userId ? null : sender)
        : await storedText(deps, error.details, sender)
    }
  }
}

// ── commit ───────────────────────────────────────────────────────────────────────
/** The commit route: each file's upload (its staging_key) sent as a message. One file answers `{ message }`; `files` answers `{ messages }`. */
export async function handleCommitRequest(deps: AttachmentsDeps, userId: string, body: Record<string, unknown>) {
  // A friend send (an agent sending as its owner) has no declared path: it registers bytes already uploaded.
  if (body.friend_user_id != null) return { message: await handleFriendCommit(deps, userId, body) }
  const messages = await commitFiles(deps, userId, filesOf(body))
  return body.files !== undefined ? { messages } : { message: messages[0] }
}

/** One file committed on its own (a send of one): its message. */
export async function handleCommit(deps: AttachmentsDeps, userId: string, body: Record<string, unknown>) {
  if (body.friend_user_id != null) return await handleFriendCommit(deps, userId, body)
  return (await commitFiles(deps, userId, [body]))[0]
}

/** One file of a commit, ready to be written: its declaration or registered bytes. */
async function prepareCommit(deps: AttachmentsDeps, userId: string, body: Record<string, unknown>) {
  const stagingKey = stagingOf(body, userId)
  const keep = keepOf(body)
  await call(deps.userRpc,'file_managed_upload_scope',{p_key:stagingKey,p_as:str(body,'sender_user_id'),p_chat:str(body,'chat_id',false),p_item:null})
  const caption = str(body, 'caption', false)
  const itemId = str(body, 'item_id', false)
  const sendGroupId = str(body, 'send_group_id', false)
  const annotations = list(body, 'annotations')
  const commitArgs = {
    p_staging_key: stagingKey,
    p_message_id: str(body, 'message_id'),
    p_chat_id: str(body, 'chat_id'),
    p_sender_user_id: str(body, 'sender_user_id'),
    p_file_name: str(body, 'file_name'),
    p_to_user_ids: recipients(body),
    p_reply_to_message_id: str(body, 'reply_to_message_id', false),
    p_thread_root_id: str(body, 'thread_root_id', false),
    p_is_thread_root: bool(body, 'is_thread_root'),
    p_is_whisper: bool(body, 'is_whisper'),
    ...(bool(body, 'is_sticker') ? { p_is_sticker: true } : {}),
    p_via_app: str(body, 'via_app', false),
    // 图配文字:库把它接在信封后面(首尾空白去掉,空的就没有)。
    ...(caption != null ? { p_caption: caption } : {}),
    // 这份字节是群文件夹里一个文件的新内容(item_id + 发送者读到它时的 updated_at)。
    ...(itemId != null ? { p_item_id: itemId, ...replacing(body) } : {}),
    // 只读:新文件生成时定下,以后谁都不能改。
    ...(bool(body, 'read_only') ? { p_read_only: true } : {}),
    // 一次发出的几个文件(gugu#2581):同一个 send_group_id + 这次一共几个。
    ...(sendGroupId != null ? { p_send_group_id: sendGroupId, p_send_group_size: int(body, 'send_group_size') } : {}),
    // The comments sent beside the caption (20261124090000).
    ...(annotations != null ? { p_annotations: annotations } : {}),
  }
  const { name, documentType } = (itemId != null ? await replacedFile(deps, itemId, commitArgs.p_sender_user_id!) : null)
    ?? { name: commitArgs.p_file_name!, documentType: null }
  // Declared (sha256 + size): the message goes now and its bytes follow (finish); otherwise the bytes are up already.
  const declared = str(body, 'sha256', false)
  if (declared) {
    // A stored key's bytes are already here: classified before the commit, as an undeclared commit's are
    // (registerStaged), so the commit makes the same name and bytes the same kind of file as their first send did.
    // Any other key's receipt is not a stored one and is left alone (file_stored_receipt answers null).
    if (stagingKey.startsWith('direct/')) await classifyStored(deps, userId, stagingKey, name, documentType)
    // The file's width and height ride along (an image's, or the size a page is drawn at), so the place its readers draw
    // while the bytes come is already its size. Settling keeps them unless the bytes give their own (an image's header).
    const width = int(body, 'width'), height = int(body, 'height')
    await call(deps.userRpc, 'attachment_declare', { p_staging_key: stagingKey, p_sha256: declared, p_size_bytes: int(body, 'size_bytes'), p_content_type: str(body, 'content_type', false),
      ...(width != null && height != null ? { p_width: width, p_height: height } : {}), ...(keep ? { p_keep: keep } : {}) })
  }
  else await registerStaged(deps, userId, stagingKey, str(body, 'content_type', false), name, undefined, documentType)
  // A live document's new content needs its bytes before it is written (writeFile).
  const verifyReplacement = declared ? async () => {
    try {
      await registerStaged(deps, userId, stagingKey, str(body, 'content_type', false), name, { pendingKey: stagingKey }, documentType)
    } catch (error) {
      // Keep the original document and the same declaration. Released clients
      // can retry a busy service while the independent byte upload completes.
      if (error instanceof Refusal && error.code === 'upload_missing') {
        throw new Refusal(503, 'upload_pending', 'The replacement bytes have not arrived yet; try again after the upload completes')
      }
      throw error
    }
  } : undefined
  return { commitArgs, declared, keep, stagingKey, verifyReplacement }
}

/** Commits one send: each file prepared, in order, then all its rows written together. */
async function commitFiles(deps: AttachmentsDeps, userId: string, bodies: Record<string, unknown>[]) {
  if (bodies.length > 1 && bodies.some(body => body.item_id != null)) {
    throw new Refusal(400, 'invalid', 'new content for a folder file is sent on its own, not as one file of several')
  }
  const files: Awaited<ReturnType<typeof prepareCommit>>[] = []
  for (const body of bodies) files.push(await prepareCommit(deps, userId, body))
  const [first] = files
  const rows = await writeFile(deps, 'attachment_send', first!.commitArgs, first!.verifyReplacement,
    () => sendRows(deps, userId, files.map(file => ({ op: 'commit', ...file.commitArgs })))) as unknown[]
  return await Promise.all(files.map(async (file, index) => {
    const message = (rows[index] ?? null) as { id?: string; file_item_id?: string | null } | null
    // A declared send keeps its copy when its bytes register; a stored key's bytes never register again, so mark it here.
    // A file the commit made a live document has no copy to keep, as registration skips it (20261204190000).
    if (message?.id && (!file.declared || file.keep && await isStoredKey(deps, userId, file.stagingKey))
      && !(file.keep && await committedDocument(deps, message, file.commitArgs.p_sender_user_id!))) {
      await keepAs(deps, file.keep, { message_id: message.id }, file.commitArgs.p_sender_user_id)
    }
    return message
  }))
}

/** An agent sending a file as its owner to the owner's friend (message_send_file_as_owner): the bytes are already up. */
async function handleFriendCommit(deps: AttachmentsDeps, userId: string, body: Record<string, unknown>) {
  const stagingKey = stagingOf(body, userId)
  await call(deps.userRpc,'file_managed_upload_scope',{p_key:stagingKey,p_as:str(body,'agent_user_id'),p_chat:str(body,'chat_id',false),p_item:null})
  // 库里那一半照 send_friend_message_as_owner 的规矩。
  const ownerArgs = {
    p_agent_user_id: str(body, 'agent_user_id'),
    p_friend_user_id: str(body, 'friend_user_id'),
    p_staging_key: stagingKey,
    p_file_name: str(body, 'file_name'),
    p_request_id: str(body, 'request_id'),
    p_caption: str(body, 'caption', false),
  }
  await registerStaged(deps, userId, stagingKey, str(body, 'content_type', false), str(body, 'file_name')!)
  return await call(deps.userRpc, 'send_friend_file_as_owner', ownerArgs)
}

/**
 * A declared attachment's bytes are up (under its own staging key, or `upload_key` when the sender resumed with a new
 * upload): hashed, checked against the declaration, and every reference moves to them. Answers {status: 'ready'}; bytes
 * that are not the declared file are refused (upload_mismatch) and the attachment reads failed.
 */
export async function handleFinish(deps: AttachmentsDeps, userId: string, body: Record<string, unknown>) {
  const pendingKey = stagingOf(body, userId)
  const uploadKey = body.upload_key == null ? pendingKey : stagingOf({ staging_key: body.upload_key }, userId)
  // Released clients still send keep here; the declaration already owns it.
  await registerStaged(deps, userId, uploadKey, str(body, 'content_type', false), str(body, 'file_name', false) ?? '', { pendingKey })
  return { status: 'ready' }
}

/** The caller's declared attachments still waiting for their bytes: a restarted sender resumes each it still holds. */
export async function handlePending(deps: AttachmentsDeps) {
  return { uploads: await call(deps.userRpc, 'attachment_pending_mine', {}) }
}

/**
 * How long the copy that just joined a chat stays (the uploader's 「临时 / 保留」): the same mark the person makes later, applied
 * after a legacy upload-first commit or folder placement. Declared sends apply it during registration instead.
 */
/** The committed message's file is a live document (its text, no bytes). A whisper's file is its own bytes, no item. */
async function committedDocument(deps: AttachmentsDeps, message: { file_item_id?: string | null }, as: string) {
  if (!message.file_item_id) return false
  const [item] = await call(deps.userRpc, 'workspace_get_as', { p_item_id: message.file_item_id, p_as_user_id: as }) as { kind: string }[]
  return item?.kind === 'document'
}

async function keepAs(deps: AttachmentsDeps, keep: Keep, ref: { message_id: string } | { item_id: string }, as: string | null) {
  if (keep) await call(deps.userRpc, 'file_storage_mark_as', { p_refs: [ref], p_action: keep, p_as: as })
}

type Keep = 'temporary' | 'permanent' | null
/** Read before anything is stored: a wrong value refuses the request, never a file sent without its class. */
function keepOf(body: Record<string, unknown>): Keep {
  const keep = str(body, 'keep', false)
  if (keep != null && keep !== 'temporary' && keep !== 'permanent') throw new Refusal(400, 'invalid', 'keep is temporary or permanent')
  return keep as Keep
}

// ── place ────────────────────────────────────────────────────────────────────────
// 只放进群文件夹、不发消息(App 写文件:gugu.files.upload / replace)。给 item_id ⇒ 那个文件换成这份字节(读到以后被改过、
// 或是只读文件,就拒);不给 ⇒ 在 folder(不给 = 根)里建一个文件,read_only 在这时定。字节的登记和提交是同一步。
export async function handlePlace(deps: AttachmentsDeps, userId: string, body: Record<string, unknown>) {
  const stagingKey = stagingOf(body, userId)
  const keep = keepOf(body)
  const itemId = str(body, 'item_id', false)
  // 以谁的身份写:调用者自己,或它自己的 agent(as_user_id;库照 *_as 的规矩核)。
  const as = str(body, 'as_user_id', false) ?? userId
  await call(deps.userRpc,'file_managed_upload_scope',{p_key:stagingKey,p_as:as,p_chat:str(body,'chat_id',false),p_item:itemId})
  const args = itemId
    ? { fn: 'file_replace_as', args: { p_staging_key: stagingKey, p_item_id: itemId, p_as_user_id: as, ...replacing(body) } }
    : {
        fn: 'file_place_as',
        args: {
          p_staging_key: stagingKey,
          p_chat_id: str(body, 'chat_id'),
          p_as_user_id: as,
          p_file_name: str(body, 'file_name'),
          p_folder: str(body, 'folder', false),
          p_source_message_ids: strings(body, 'source_message_ids'),
          p_read_only: bool(body, 'read_only'),
        },
      }
  const { name, documentType } = (itemId ? await replacedFile(deps, itemId, as) : null)
    ?? { name: str(body, 'file_name', false) ?? '', documentType: null }
  await registerStaged(deps, userId, stagingKey, str(body, 'content_type', false), name, undefined, documentType)
  const rows = (await writeFile(deps, args.fn, args.args)) as unknown[]
  const item = rows[0] as { id?: string } | undefined
  if (item?.id) await keepAs(deps, keep, { item_id: item.id }, as)
  return item ?? null
}

/** The deps of a signed-in caller, made by the service for `account`: every database check runs as that account
 * (chat.attachments_call_for, service role only), and only the calls that function admits can be made. */
export function forAccount(deps: AttachmentsDeps, account: string): AttachmentsDeps {
  return { ...deps, userRpc: (fn, args) => deps.serviceRpc('attachments_call_for', { p_account: account, p_fn: fn, p_args: args }) }
}

/**
 * The service putting a new file into a conversation for an account (a paid video finished after its caller stopped
 * waiting): `upload` then `place`, the very handlers a signed-in caller uses, with every database check made as that
 * account (forAccount). The caller names the account and the identity it writes as; nothing is inferred. Only a new
 * file: no replacement, parts, keep class or upload without its SHA-256 (a bot's document, bot-api/upload.ts, is the
 * one staged upload that function admits).
 */
export async function handleServiceFile(deps: AttachmentsDeps, route: 'upload' | 'place', body: Record<string, unknown>) {
  const account = str(body, 'account')!
  str(body, route === 'upload' ? 'as' : 'as_user_id')
  for (const key of ['item_id', 'parts', 'keep']) {
    if (body[key] !== undefined) throw new Refusal(400, 'invalid', `${key} is not available when placing for an account`)
  }
  if (route === 'upload') str(body, 'sha256')
  const service = forAccount(deps, account)
  return route === 'upload' ? await handleUpload(service, account, body) : await handlePlace(service, account, body)
}

/**
 * An image's preview: its sender uploaded it (with no chat) under `staging_key`; registered here like any upload and
 * offered for the image's bytes (`sha256`); files holding those bytes take it (chat.file_previews).
 */
export async function handlePreviewOffer(deps: AttachmentsDeps, userId: string, body: Record<string, unknown>) {
  const stagingKey = stagingOf(body, userId)
  await registerStaged(deps, userId, stagingKey, null, 'preview')
  return await call(deps.serviceRpc, 'file_preview_offer', { p_uploader: userId, p_key: stagingKey, p_sha256: str(body, 'sha256') })
}

export function stagingOf(body: Record<string, unknown>, userId: string): string {
  const stagingKey = str(body, 'staging_key')!
  if (STAGING.exec(stagingKey)?.[1] !== userId) throw new Refusal(400, 'invalid', 'staging_key is not an upload of yours')
  return stagingKey
}

/** A stored direct key: this account's receipt for bytes it already stores, with no permit (so no upload row). */
async function isStoredKey(deps: AttachmentsDeps, userId: string, key: string) {
  if (!key.startsWith('direct/')) return false
  const { error } = await deps.serviceRpc('file_managed_upload_for', { p_key: key, p_user: userId })
  return error?.hint === 'file_transfer_denied'
}

/**
 * A stored receipt's bytes classified as an inspected upload's are (design I12): the one classifier over the
 * file's name and first bytes, its text projection recorded on the receipt where an upload records it. A
 * receipt over the live-text limit is a stored file by that classifier's first rule and is not read.
 */
async function classifyStored(deps: AttachmentsDeps, userId: string, key: string, fileName: string, documentType: string | null) {
  const receipt = await call(deps.serviceRpc, 'file_stored_receipt', { p_key: key, p_user: userId }) as
    { object_name: string; size_bytes: number; document: boolean } | null
  if (!receipt || receipt.document || Number(receipt.size_bytes) > deps.textFiles.maxBytes) return
  const read = await objectStorage(deps).head(receipt.object_name, deps.textFiles.maxBytes + 1)
  if (!read) throw new Refusal(409, 'upload_missing', 'the stored bytes are not there; upload the file again')
  const document = deps.textFiles.classify(fileName, read.head, documentType)
  if (document.kind !== 'document') return
  await call(deps.serviceRpc, 'file_stored_receipt_document', { p_key: key, p_user: userId,
    p_document: { text: document.text, content_type: document.contentType } })
}

/** 暂存的字节:算哈希、存进 OSS 的最终位置、登记成 blob(提交和放进文件夹共用)。暂存已经没了 ⇒ 交给库认上一次的登记。 */
export async function registerStaged(deps: AttachmentsDeps, userId: string, stagingKey: string, declaredType: string | null, fileName: string, settle?: { pendingKey: string },
  documentType: string | null = null) {
  const direct = stagingKey.startsWith('direct/')
  const replay = () => call(deps.serviceRpc, 'file_blob_settle', {
    p_uploader: userId, p_pending_key: settle!.pendingKey, p_upload_key: stagingKey,
    p_sha256: null, p_size_bytes: null, p_content_type: null,
  })
  const found = await deps.serviceRpc('file_managed_upload_for', { p_key: stagingKey, p_user: userId })
  if (found.error) {
    // A stored direct key has no reservation: a receipt for bytes this account already stores. Nothing to copy; the
    // library resolves it by its receipt (and refuses it where the receipt is not this caller's). It is classified as
    // an upload is (classifyStored): the same name and bytes are the same kind of file. A declaration finishing under
    // it settles by the receipt, which carries that projection into the declaration (file_blob_settle).
    if (!(direct && found.error.hint === 'file_transfer_denied')) throw refusalFromDb(found.error)
    await classifyStored(deps, userId, stagingKey, fileName, documentType)
    if (settle) await replay()
    return
  }
  const permit = found.data as { max_bytes:number; blob_id?:string | null; staging_deleted?:boolean; object_key?:string | null }
  // Settling by receipt alone is for a registered staging upload whose copy is gone (the database admits nothing else).
  // A registered direct permit's bytes are still at its final object: a repeated finish reads them again and settles
  // with them, which answers the same blob.
  if (settle && permit.blob_id && permit.staging_deleted) {
    await replay()
    return
  }
  if (direct) return await registerDirect(deps, userId, stagingKey, permit, declaredType, fileName, settle, documentType)
  const store=objectStorage(deps)
  let read: InspectedObject | null = null
  try {
    read=await store.inspect(stagingKey,Number(permit.max_bytes),deps.textFiles.maxBytes + 1)
  } catch (error) {
    if (error instanceof ObjectStorageError && error.status === 413) throw tooLarge('file exceeds its upload reservation', error.limitBytes)
    if (error instanceof ObjectStorageError && error.status === 503) throw storageUnavailable(error)
    if (error instanceof ObjectStorageError && error.status === 412) throw new Refusal(409, 'upload_changed', 'the upload changed while it was being committed; upload it again')
    // 暂存对象没了:要么没传上来,要么上一次已经登记过、删了暂存(重试)—— 交给库认那次登记。
    if (!(error instanceof ObjectStorageError && error.status === 404)) throw error
  }
  // A declared attachment settles only on bytes hashed here: no staged object, nothing to settle it with.
  if (!read && settle) throw new Refusal(409, 'upload_missing', 'the upload is not there; upload the file again')
  if (read) {
    const { bytes, revision, sizeBytes } = read
    if (sizeBytes === 0) throw new Refusal(400, 'invalid', 'an attachment has at least one byte')
    if (bytes.length < Math.min(sizeBytes, deps.textFiles.maxBytes + 1)) {
      throw new Refusal(503, 'not_configured', 'Object inspection did not retain the complete bounded text')
    }
    const document = deps.textFiles.classify(fileName, bytes.subarray(0, deps.textFiles.maxBytes + 1), documentType)
    const sha = read.sha256
    const type = blobType(declaredType, bytes)
    const finalKey = `u/${userId}/${sha}`
    const headers = objectHeaders(type, IMMUTABLE)
    const copy = async () => {
      try {
        await objectStorage(deps).promote(stagingKey, finalKey, revision, headers)
      } catch (error) {
        // 暂存对象在读完之后换了内容:算的哈希不是它的了,不能拿这个名字存。
        if (error instanceof ObjectStorageError && error.status === 412) throw new Refusal(409, 'upload_changed', 'the upload changed while it was being committed; upload it again')
        throw error
      }
    }
    // 先复制、再登记:登记的 blob 一定已经有字节。撞上正在回收的同一份内容(HINT file_blob_deleting)就等一下、
    // 重新复制再登记 —— 回收那一边删完对象才删行,不复制的话字节可能已经没了。
    let created = false
    for (let attempt = 1; ; attempt++) {
      await copy()
      const { data, error } = settle
        ? await deps.serviceRpc('file_blob_settle', {
          p_uploader: userId, p_pending_key: settle.pendingKey, p_upload_key: stagingKey, p_sha256: sha, p_size_bytes: sizeBytes,
          p_content_type: type.contentType, p_width: type.width, p_height: type.height,
          p_document: document.kind === 'document' ? { text: document.text, content_type: document.contentType } : null,
        })
        : await deps.serviceRpc('file_blob_register', {
          p_uploader: userId,
          p_staging_key: stagingKey,
          p_sha256: sha,
          p_size_bytes: sizeBytes,
          p_content_type: type.contentType,
          p_width: type.width,
          p_height: type.height,
        })
      if (!error && settle && (data as { status?: string } | null)?.status === 'failed') {
        throw new Refusal(409, 'upload_mismatch', 'the uploaded bytes are not the file this message declared')
      }
      if (!error) {
        created = settle ? (data as { created?: boolean }).created === true : ((data as { created?: boolean }[] | null)?.[0]?.created) === true
        break
      }
      if (error.hint !== 'file_blob_deleting' || attempt >= 5) throw refusalFromDb(error)
      await new Promise((r) => setTimeout(r, deps.retryDelayMs ?? 1000))
    }
    // 新建的一行:复制和登记之间,回收可能把同一个 sha 的旧 blob 整个收完(连对象一起删了)。这时上传登记已经引用着
    // 新的一行,回收领不走它 —— 返回之前看一眼,对象不在就再复制一次。
    // Settle already made the storage ready: a repair copy can briefly answer 404, which retryFileDownload retries.
    if (created && !(await objectStorage(deps).exists(finalKey))) await copy()
    if (!settle) await call(deps.serviceRpc,'file_managed_upload_registered',{p_key:stagingKey,p_user:userId,
      p_document:document.kind === 'document' ? {text:document.text,content_type:document.contentType} : null})
    // Registration settled the reservation; the staging copy is now redundant. GC removes it once the permit has expired
    // (a replay of the still-valid signature could recreate a copy deleted earlier) and its blob's object is verified.
  }
}

/**
 * A direct permit's bytes are already at their final object: HEAD-sized against the declaration, and only its head read
 * for type, dimensions and document text. Its sha256 is the uploader's claim (the object's name); readers verify it.
 */
async function registerDirect(deps: AttachmentsDeps, userId: string, key: string, permit: { max_bytes: number; object_key?: string | null },
  declaredType: string | null, fileName: string, settle: { pendingKey: string } | undefined, documentType: string | null) {
  const object = permit.object_key
  if (!object) throw new Refusal(503, 'not_configured', 'A direct upload permit names no object')
  const store = objectStorage(deps), size = Number(permit.max_bytes), retain = deps.textFiles.maxBytes + 1
  const read = async () => {
    const h = await store.head(object, retain).catch((error) => {
      if (error instanceof ObjectStorageError && error.status === 503) throw storageUnavailable(error)
      throw error
    })
    if (!h) throw new Refusal(409, 'upload_missing', 'the upload is not there; upload the file again')
    return h
  }
  const h = await read()
  if (h.size !== size) {
    // Where the provider does not bound the size, the object is this permit's own and nothing references it yet.
    if (!store.sizeEnforced) await store.remove(object)
    throw new Refusal(409, 'upload_changed', `the upload is ${h.size} bytes, not ${size}; upload the file again`)
  }
  if (h.head.length < Math.min(size, retain)) throw new Refusal(503, 'not_configured', 'Object read did not return the complete bounded head')
  const sha = object.slice(object.lastIndexOf('/') + 1)
  const document = deps.textFiles.classify(fileName, h.head, documentType)
  const type = blobType(declaredType, h.head)
  for (let attempt = 1; ; attempt++) {
    // The same object's previous blob being collected: wait, and register again only while the bytes are still there.
    if (attempt > 1) await read()
    const { data, error } = settle
      ? await deps.serviceRpc('file_blob_settle', {
        p_uploader: userId, p_pending_key: settle.pendingKey, p_upload_key: key, p_sha256: sha, p_size_bytes: h.size,
        p_content_type: type.contentType, p_width: type.width, p_height: type.height,
        p_document: document.kind === 'document' ? { text: document.text, content_type: document.contentType } : null,
      })
      : await deps.serviceRpc('file_blob_register', {
        p_uploader: userId, p_staging_key: key, p_sha256: sha, p_size_bytes: h.size,
        p_content_type: type.contentType, p_width: type.width, p_height: type.height,
      })
    if (!error && settle && (data as { status?: string } | null)?.status === 'failed') {
      throw new Refusal(409, 'upload_mismatch', 'the uploaded bytes are not the file this message declared')
    }
    if (!error) break
    if (error.hint !== 'file_blob_deleting' || attempt >= 5) throw refusalFromDb(error)
    await new Promise((r) => setTimeout(r, deps.retryDelayMs ?? 1000))
  }
  if (!settle) await call(deps.serviceRpc, 'file_managed_upload_registered', { p_key: key, p_user: userId,
    p_document: document.kind === 'document' ? { text: document.text, content_type: document.contentType } : null })
}

// ── forward ──────────────────────────────────────────────────────────────────────
/**
 * A stored object's bytes, up to `maxBytes` (beyond that the store refuses with ObjectStorageError 413 too_large): a managed
 * one where it is, one in a bucket through a signed URL.
 */
export async function readStored(deps: AttachmentsDeps, bucket: string, object: string, maxBytes: number) {
  if (bucket === 'oss') return await objectStorage(deps).inspect(object, maxBytes, maxBytes + 1)
  const signed = await deps.storageSignedUrl(bucket, object, 60)
  const response = await deps.fetch(signed, { signal: AbortSignal.timeout(30_000) })
  if (!response.ok || !response.body) throw new Refusal(response.status || 502, 'source_unavailable', 'Stored bytes could not be read')
  return await inspectFileStream(response.body, maxBytes, maxBytes + 1)
}

/** The forward route: a file message forwarded, `{ message }`; `files` (one send forwarded together): `{ messages }`. `caption`: the forwarder's, replacing the source's. */
export async function handleForward(deps: AttachmentsDeps, userId: string, body: Record<string, unknown>) {
  const rows = await sendRows(deps, userId, filesOf(body).map(file => {
    const forwardGroup = str(file, 'send_group_id', false)
    // Absent or null: the copy keeps the source's caption. Any string, even "" (str reads that as absent): it replaces it.
    const caption = file.caption === '' ? '' : str(file, 'caption', false)
    return {
      op: 'forward',
      p_source_message_id: str(file, 'source_message_id'),
      p_message_id: str(file, 'message_id'),
      p_chat_id: str(file, 'chat_id'),
      p_sender_user_id: str(file, 'sender_user_id'),
      p_to_user_ids: recipients(file),
      p_thread_root_id: str(file, 'thread_root_id', false),
      p_is_thread_root: bool(file, 'is_thread_root'),
      p_is_whisper: bool(file, 'is_whisper'),
      // The forwarder's words in place of the source's caption; not given, the copy keeps the source's.
      ...(caption != null ? { p_caption: caption } : {}),
      // Files forwarded together stay one send where they land (gugu#2581).
      ...(forwardGroup != null ? { p_send_group_id: forwardGroup, p_send_group_size: int(file, 'send_group_size') } : {}),
    }
  }))
  return body.files !== undefined ? { messages: rows } : { message: rows[0] ?? null }
}

// ── share ────────────────────────────────────────────────────────────────────────
// 群文件夹里的一个文件按引用发出去(以调用者的身份 attachment_share):不传字节,消息就是关于那个文件的。同一个群里就是它本身;
// 选了只读而它可写,或是发到别的群,就是一个新文件(read_only 继承它,或按发送者选的)。`version`(@@@legacy-shim,老客户端
// 还会带)照收不用。一个文件答 `{ message }`;`files`(一次发出的几个)答 `{ messages }`。
export async function handleShare(deps: AttachmentsDeps, userId: string, body: Record<string, unknown>) {
  const rows = await sendRows(deps, userId, filesOf(body).map(file => {
    const caption = str(file, 'caption', false)
    const sendGroup = str(file, 'send_group_id', false)
    int(file, 'version')
    return {
      op: 'share',
      p_item_id: str(file, 'item_id'),
      p_message_id: str(file, 'message_id'),
      p_chat_id: str(file, 'chat_id'),
      p_sender_user_id: str(file, 'sender_user_id'),
      p_to_user_ids: recipients(file),
      p_reply_to_message_id: str(file, 'reply_to_message_id', false),
      p_thread_root_id: str(file, 'thread_root_id', false),
      p_is_thread_root: bool(file, 'is_thread_root'),
      p_via_app: str(file, 'via_app', false),
      ...(caption != null ? { p_caption: caption } : {}),
      p_read_only: bool(file, 'read_only'),
      ...(bool(file, 'is_sticker') ? { p_is_sticker: true } : {}),
      // #2581 Files sent together by reference are one send, as uploaded (commit) and forwarded ones are.
      ...(sendGroup != null ? { p_send_group_id: sendGroup, p_send_group_size: int(file, 'send_group_size') } : {}),
    }
  }))
  return body.files !== undefined ? { messages: rows } : { message: rows[0] ?? null }
}

// ── urls ─────────────────────────────────────────────────────────────────────────
export async function handleUrls(deps: AttachmentsDeps, userId: string, body: Record<string, unknown>) {
  if (!Array.isArray(body.refs)||!body.refs.length||body.refs.length>200) throw new Refusal(400,'invalid','refs is a list of 1 to 200 file references')
  const refs=body.refs.map(fileRef)
  const urls=await Promise.all(refs.map(ref=>handleFileDownload(deps,userId,{ref,as:body.as??userId,request_id:deps.uuid()})))
  return {urls:urls.filter(row=>row.status!=='gone')}
}

// ── gc ───────────────────────────────────────────────────────────────────────────
interface Claimed {
  blob_id: string
  claim_token: string
  bucket_id: string
  object_name: string
  content_type: string
}

/** Multipart uploads whose permit expired are abandoned in the store, then forgotten; a failure is tried again in a later round. */
async function abandonExpiredParts(deps: AttachmentsDeps, remaining: number, guard: () => Promise<void>) {
  if (remaining === 0) return 0
  const parts = objectStorage(deps).parts
  if (!parts) return 0
  await guard()
  const stale = ((await call(deps.serviceRpc, 'file_managed_upload_parts_claim', { p_limit: remaining })) ?? []) as
    Array<{ staging_key: string; account_id: string; upload_id: string; object_key?: string | null }>
  if (!Array.isArray(stale) || stale.length > remaining) throw new Refusal(503, 'not_configured', 'Multipart GC claim exceeds its bound')
  for (const row of stale) {
    await guard()
    try {
      await parts.abandon(row.object_key ?? row.staging_key, row.upload_id)
      await call(deps.serviceRpc, 'file_managed_upload_parts_clear', { p_key: row.staging_key, p_user: row.account_id, p_upload_id: row.upload_id })
    } catch (error) {
      reportGcFailure(deps, 'gc_abandon_failed', { key: gcStagingKey(row.staging_key) }, error)
    }
  }
  return stale.length
}

type CopyLeftover = { staging_key: string; kind: 'abandoned' | 'registered' | 'orphaned'; copy_key: string; upload_id: string | null
  object_owned: boolean; blob_object: string | null; blob_size: number | null }

/**
 * An upload's leftover copy (file_private.upload_copy_leftovers): an abandoned upload's bytes, a registered upload's
 * staging copy, or the staging copy of a collected blob. A registered copy is removed only when its blob's object holds
 * the same bytes: both exist with the blob's size and the same provider checksum, which a server-side copy keeps.
 * Otherwise it is kept and logged. The outcome is recorded only once the store confirms it.
 */
async function verdictFor(store: AttachmentObjectStorage, row: CopyLeftover): Promise<{ remove: boolean; evidence: string }> {
  if (row.kind === 'abandoned') {
    return row.object_owned ? { remove: false, evidence: 'abandoned:object-owned' }
      : { remove: true, evidence: row.copy_key.startsWith('u/') ? 'abandoned:object-deleted' : 'abandoned:staging-deleted' }
  }
  if (row.kind === 'orphaned') return { remove: true, evidence: 'orphaned:deleted' }
  if (!store.fingerprint || !row.blob_object || row.blob_size == null) throw new Error('a registered copy on a store that cannot verify it')
  const copy = await store.fingerprint(row.copy_key)
  if (!copy) return { remove: false, evidence: 'copy:absent' }
  const kept = await store.fingerprint(row.blob_object)
  if (!kept) return { remove: false, evidence: 'kept:object-missing' }
  if (copy.size !== row.blob_size || kept.size !== row.blob_size) return { remove: false, evidence: 'kept:size-mismatch' }
  if (copy.checksum !== kept.checksum) return { remove: false, evidence: 'kept:checksum-mismatch' }
  return { remove: true, evidence: 'copy:verified-deleted' }
}

async function cleanupUploadCopies(deps: AttachmentsDeps, remaining: number, guard: () => Promise<void>) {
  if (remaining <= 0) return 0
  await guard()
  const limit = Math.min(remaining, 50)
  const store = objectStorage(deps)
  const rows = ((await call(deps.serviceRpc, 'file_upload_cleanup_claim', { p_limit: limit, p_registered: !!store.fingerprint })) ?? []) as CopyLeftover[]
  if (!Array.isArray(rows) || rows.length > limit) throw new Refusal(503, 'not_configured', 'Upload cleanup claim exceeds its bound')
  for (const row of rows) {
    await guard()
    try {
      if (row.kind === 'abandoned' && row.upload_id) {
        if (!store.parts) throw new Error('a multipart upload on a store without parts')
        await store.parts.abandon(row.copy_key, row.upload_id)
      }
      const verdict = await verdictFor(store, row)
      if (verdict.evidence.startsWith('kept:')) { deps.log('gc_copy_kept', { key: gcStagingKey(row.staging_key), reason: verdict.evidence }); continue }
      if (verdict.remove) {
        await store.remove(row.copy_key)
        if (await store.exists(row.copy_key)) throw new Error('copy still present after delete')
      }
      await call(deps.serviceRpc, 'file_upload_cleanup_done', { p_key: row.staging_key, p_evidence: verdict.evidence })
    } catch (error) {
      reportGcFailure(deps, 'gc_copy_cleanup_failed', { key: gcStagingKey(row.staging_key) }, error)
    }
  }
  return rows.length
}

/**
 * A dry run of the copy cleanup for an operator: the next page of candidates in key order with the verdict each would
 * get. Reads metadata only; removes and records nothing.
 */
export async function auditUploadCopies(deps: AttachmentsDeps, after: string | null, limit: number) {
  const store = objectStorage(deps)
  const rows = ((await call(deps.serviceRpc, 'file_upload_cleanup_audit', { p_after: after, p_limit: limit })) ?? []) as CopyLeftover[]
  const out = []
  for (const row of rows) {
    let verdict: string
    try {
      verdict = row.kind === 'registered' && !store.fingerprint ? 'kept:unverifiable' : (await verdictFor(store, row)).evidence
    } catch (error) { verdict = 'error:' + String(error).slice(0, 200) }
    out.push({ staging_key: row.staging_key, kind: row.kind, bytes: row.blob_size, verdict })
  }
  return { rows: out, next: rows.length ? rows[rows.length - 1].staging_key : null }
}

/** The attachments GC run: collection under its lease. */
export async function handleGc(deps: AttachmentsDeps, entry: 'kick' = 'kick',
  sweepStaging?: (remaining: number, guard: () => Promise<void>) => Promise<void>) {
  return (await collectUnderLease(deps, entry, sweepStaging)).result
}

// Only owned-format staging keys and typed diagnostics belong in a GC log or durable GC error.
const gcStagingKey = (key: string) => UUID.test(STAGING.exec(key)?.[1] ?? '') ? key : undefined
function reportGcFailure(deps: AttachmentsDeps, stage: string, ids: Record<string, unknown>, error: unknown) {
  const storage = error instanceof ObjectStorageError ? error : undefined
  const storage_status = storage && Number.isInteger(storage.status) && storage.status >= 100 && storage.status <= 599 ? storage.status : undefined
  const storage_code = typeof storage?.code === 'string' && /^[A-Za-z][A-Za-z0-9_]{0,39}$/.test(storage.code) ? storage.code : undefined
  const db_code = error instanceof Refusal ? error.dbCode : undefined
  deps.log(stage, { ...ids, storage_status, storage_code, db_code })
  if (!storage) return db_code ?? 'gc_operation_failed'
  return `object_storage_error${storage_status === undefined ? '' : ` status=${storage_status}`}${storage_code === undefined ? '' : ` code=${storage_code}`}`
}

async function collectUnderLease(deps: AttachmentsDeps, entry: 'kick',
  sweepStaging?: (remaining: number, guard: () => Promise<void>) => Promise<void>) {
  const result = { claimed: 0, deleted: 0, failed: 0 }
  let claimedCount: number | null = null
  let removed = 0
  let completed = false, acquired = false
  let token: string | null = null
  try {
    // collect: whether this run may expire and collect blobs (file_blob_gc_control.enabled). Copy cleanup and expired
    // multipart uploads run either way; a database from before the flag only leases a collecting run.
    const run = await call(deps.serviceRpc, 'file_blob_gc_run_begin', {}) as
      { acquired: boolean; token?: string; batch_limit: number; concurrency: number; collect?: boolean }
    if (!run || typeof run.acquired !== 'boolean' || ![5, 50].includes(run.batch_limit) || run.concurrency !== 1) {
      throw new Refusal(503, 'not_configured', 'Attachment GC control is unavailable')
    }
    if (!run.acquired) { claimedCount = 0; completed = true; return { result, acquired } }
    if (typeof run.token !== 'string' || !UUID.test(run.token)) throw new Refusal(503, 'not_configured', 'Invalid GC consumer receipt')
    token = run.token
    const guard = async () => {
      if (await call(deps.serviceRpc, 'file_blob_gc_run_renew', { p_token: token }) !== true) {
        throw new Refusal(503, 'not_configured', 'Attachment GC consumer is no longer permitted')
      }
    }
    const collect = run.collect !== false
    if (collect) await call(deps.serviceRpc, 'file_transfer_expire', { p_limit: 500 })
    const claimed = collect ? ((await call(deps.serviceRpc, 'file_blob_gc_run_claim', { p_token: token })) ?? []) as Claimed[] : []
    if (!Array.isArray(claimed) || claimed.length > run.batch_limit) throw new Refusal(503, 'not_configured', 'Attachment GC claim exceeds its bound')
    result.claimed = claimed.length
    claimedCount = claimed.length
    for (const job of claimed) {
      await guard()
      try {
        // A declaration whose bytes never came (pending): its staging object, if any, is the provider's to expire.
        if (job.bucket_id === 'pending') {
          // nothing stored under its name
        } else if (job.bucket_id === 'oss' || job.bucket_id === 'temporary') {
          // @@@drain - 'temporary': relay copies left from temporary transfers (20261203100000), kept in the same store.
          await objectStorage(deps).remove(job.object_name)
          removed++
          // 清边缘缓存只是清理(见 refreshCdn):失败了记一行,不挡回收。
          if (job.bucket_id === 'oss') await objectStorage(deps).invalidate(job.object_name)
            .catch(() => deps.log('cdn_refresh_failed', { blob: job.blob_id }))
        } else {
          await deps.storageRemove(job.bucket_id, job.object_name)
          removed++
        }
        await call(deps.serviceRpc, 'file_blob_gc_finish', { p_blob_id: job.blob_id, p_claim_token: job.claim_token })
        result.deleted++
      } catch (error) {
        result.failed++
        const summary = reportGcFailure(deps, 'gc_failed', { blob: job.blob_id }, error)
        await call(deps.serviceRpc, 'file_blob_gc_fail', { p_blob_id: job.blob_id, p_claim_token: job.claim_token, p_error: summary })
          .catch((error) => deps.log('gc_fail_report_failed', { blob: job.blob_id, db_code: error instanceof Refusal ? error.dbCode : undefined }))
      }
    }
    // Staging cleanup shares the same lease and remaining server-side budget.
    // A disabled or busy collector cannot delete via this second path either.
    const remaining = run.batch_limit - claimed.length
    const abandoned = await abandonExpiredParts(deps, remaining, guard)
    const cleaned = await cleanupUploadCopies(deps, remaining - abandoned, guard)
    if (sweepStaging && remaining > abandoned + cleaned) await sweepStaging(remaining - abandoned - cleaned, guard)
    acquired = true
    completed = true
    return { result, acquired }
  } finally {
    if (token) {
      // run_end clears only this run's own token, so a second attempt cannot end another run's lease (#423).
      try { await call(deps.serviceRpc, 'file_blob_gc_run_end', { p_token: token }) }
      catch {
        try { await call(deps.serviceRpc, 'file_blob_gc_run_end', { p_token: token }) }
        catch { try { deps.log('gc_release_failed', { entry }) } catch { /* Keep the original outcome. */ } }
      }
    }
    try {
      const at = deps.now().toISOString()
      // Removal may succeed even when its database confirmation fails. Keep both counts without changing the API result.
      deps.log('gc_result', { entry, at, day: at.slice(0, 10), claimed: claimedCount, deleted: removed,
        finished: result.deleted, failed: result.failed, outcome: completed ? 'completed' : 'error' })
    } catch (error) {
      try {
        console.error(JSON.stringify({ fn: 'attachments', stage: 'gc_result_log_failed', entry,
          error_type: typeof error, message: 'GC summary logging failed' }))
      } catch { /* Even unavailable stderr must not replace the GC result or original exception. */ }
    }
  }
}


/**
 * Sessions no longer hand files to each other through the cloud: the same computer passes a local path;
 * another machine uses SSH or a group folder's gugu-file:// link. Released clients still call the old routes and still
 * name old references; they are told so, in words a model can act on.
 */
export const SESSION_ATTACHMENTS_RETIRED = 'Session file handoff was retired and its files were deleted. On the same computer, '
  + 'send the local path; for another machine, file_put the file into a group you share and send its gugu-file:// link.'
