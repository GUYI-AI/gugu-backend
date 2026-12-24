// HTTP side of a group webhook. No platform imports, so unit tests run it.
//
//   POST …/group-webhook/<token>        {"text" | "content": Markdown, "idempotency_key"?: string}
//                                        (or an Idempotency-Key header)
//   POST …/group-webhook/<token>/slack  a Slack incoming-webhook payload, JSON or payload=<json> form
//
//   200 {"ok":true,"message_id"}   400 invalid_payload | mentions_not_supported   403 disabled   404 not_found
//   409 idempotency_conflict | targets_left_group   410 group_unavailable   413 too_large
//   429 rate_limited (+ Retry-After)   405 method_not_allowed   503 unavailable
//
// Who a message points at is set on the webhook by the group's owner or admins, never by the
// caller: a body that carries `mentions` is refused, not ignored, so a caller expecting to notify someone learns it
// did not. The token is the credential. It is never logged, echoed or put in an error.
import { slackToMarkdown } from './slack.ts'

export const MAX_BODY_BYTES = 20 * 1024
export const MAX_CONTENT_CHARS = 4000
const TOKEN = /^ggwh_[A-Za-z0-9]{40}$/
const IDEMPOTENCY_KEY = /^[\x20-\x7e]{1,128}$/

export interface PostInput { token: string; idempotencyKey: string | null; content: string }
export type PostResult = { ok: true; message_id: string } | { ok: false; error: string; retry_after?: number }
export type Post = (input: PostInput) => Promise<PostResult>
export type Log = (event: Record<string, string | number>) => void

const STATUS: Record<string, number> = {
  invalid_payload: 400, mentions_not_supported: 400, disabled: 403, not_found: 404, idempotency_conflict: 409,
  targets_left_group: 409, group_unavailable: 410, content_rejected: 403, too_large: 413, rate_limited: 429,
}

function reply(status: number, body: Record<string, unknown>, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...headers },
  })
}
const refuse = (error: string, headers?: Record<string, string>) => reply(STATUS[error] ?? 400, { ok: false, error }, headers)

class Refusal extends Error {}

/** The body, at most MAX_BODY_BYTES; null when it is larger (read no further). */
async function readBody(request: Request): Promise<Uint8Array | null> {
  const declared = Number(request.headers.get('content-length') ?? '0')
  if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) return null
  if (!request.body) return new Uint8Array()
  const reader = request.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    total += value.byteLength
    if (total > MAX_BODY_BYTES) { await reader.cancel().catch(() => {}); return null }
    chunks.push(value)
  }
  const body = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) { body.set(chunk, offset); offset += chunk.byteLength }
  return body
}

function payloadFields(text: string): Record<string, unknown> {
  let body: unknown
  try { body = JSON.parse(text) } catch { throw new Refusal('invalid_payload') }
  if (typeof body !== 'object' || body === null || Array.isArray(body)) throw new Refusal('invalid_payload')
  if (Object.hasOwn(body, 'mentions')) throw new Refusal('mentions_not_supported')
  return body as Record<string, unknown>
}

const charCount = (text: string) => [...text].length

function checkedContent(text: string): string {
  if (text.trim() === '' || text.includes('\u0000')) throw new Refusal('invalid_payload')
  if (charCount(text) > MAX_CONTENT_CHARS) throw new Refusal('too_large')
  return text
}

function idempotencyKey(header: string | null, field: unknown): string | null {
  if (field !== undefined && field !== null && typeof field !== 'string') throw new Refusal('invalid_payload')
  const fromHeader = header === null ? null : header.trim()
  const fromBody = typeof field === 'string' ? field.trim() : null
  if (fromHeader !== null && fromBody !== null && fromHeader !== fromBody) throw new Refusal('invalid_payload')
  const key = fromHeader ?? fromBody
  if (key === null) return null
  if (!IDEMPOTENCY_KEY.test(key)) throw new Refusal('invalid_payload')
  return key
}

function nativeInput(text: string, request: Request): Omit<PostInput, 'token'> {
  const fields = payloadFields(text)
  const content = typeof fields.text === 'string' ? fields.text : fields.content
  if (typeof content !== 'string') throw new Refusal('invalid_payload')
  return {
    content: checkedContent(content),
    idempotencyKey: idempotencyKey(request.headers.get('idempotency-key'), fields.idempotency_key),
  }
}

function slackInput(text: string, request: Request): Omit<PostInput, 'token'> {
  const type = (request.headers.get('content-type') ?? '').toLowerCase()
  let payloadText = text
  if (type.startsWith('application/x-www-form-urlencoded')) {
    const fields = new URLSearchParams(text)
    if (fields.has('mentions')) throw new Refusal('mentions_not_supported')
    const form = fields.get('payload')
    if (form === null) throw new Refusal('invalid_payload')
    payloadText = form
  }
  let markdown = slackToMarkdown(payloadFields(payloadText))
  if (markdown === '' || markdown.includes('\u0000')) throw new Refusal('invalid_payload')
  // A sender cannot size a conversion it does not see: shorten it rather than refuse it.
  if (charCount(markdown) > MAX_CONTENT_CHARS) markdown = [...markdown].slice(0, MAX_CONTENT_CHARS - 1).join('') + '…'
  return { content: markdown, idempotencyKey: idempotencyKey(request.headers.get('idempotency-key'), undefined) }
}

/**
 * The RPC behind Post: chat.webhook_post, called as service_role. An RPC error keeps only its code (it may quote the call),
 * except a deployment's content rule refusing the post (HINT): the sender is told, so it does not retry.
 */
export type Rpc = (fn: 'webhook_post', args: Record<string, unknown>) =>
  PromiseLike<{ data: unknown; error: { code?: string; hint?: string } | null }>
export function rpcPost(rpc: Rpc): Post {
  return async (input) => {
    const { data, error } = await rpc('webhook_post', {
      p_token: input.token, p_idempotency_key: input.idempotencyKey, p_content: input.content,
    })
    if (error?.hint === 'content_rejected' || error?.hint === 'group_unavailable') return { ok: false, error: error.hint }
    if (error) throw Object.assign(new Error('webhook_post failed'), { name: `rpc_${error.code ?? 'error'}` })
    return data as PostResult
  }
}

export async function handleWebhookRequest(request: Request, post: Post, log: Log = () => {}): Promise<Response> {
  const parts = new URL(request.url).pathname.split('/').filter((part) => part !== '')
  const at = parts.lastIndexOf('group-webhook')
  const rest = at < 0 ? [] : parts.slice(at + 1)
  const route = rest.length === 1 ? 'native' : rest.length === 2 && rest[1] === 'slack' ? 'slack' : null
  if (route === null || !TOKEN.test(rest[0])) return refuse('not_found')
  if (request.method !== 'POST') return reply(405, { ok: false, error: 'method_not_allowed' }, { allow: 'POST' })
  const token = rest[0]
  try {
    const bytes = await readBody(request)
    if (bytes === null) return refuse('too_large')
    let text: string
    try { text = new TextDecoder('utf-8', { fatal: true }).decode(bytes) } catch { return refuse('invalid_payload') }
    const input = route === 'slack' ? slackInput(text, request) : nativeInput(text, request)
    let result: PostResult
    try {
      result = await post({ token, ...input })
    } catch (error) {
      log({ fn: 'group-webhook', route, outcome: 'unavailable', reason: error instanceof Error ? error.name : 'unknown' })
      return reply(503, { ok: false, error: 'unavailable' })
    }
    if (result.ok) {
      log({ fn: 'group-webhook', route, outcome: 'ok' })
      return reply(200, { ok: true, message_id: result.message_id })
    }
    log({ fn: 'group-webhook', route, outcome: result.error })
    if (result.error === 'rate_limited') {
      const wait = Number.isInteger(result.retry_after) && (result.retry_after as number) > 0 ? result.retry_after as number : 60
      return refuse('rate_limited', { 'retry-after': String(wait) })
    }
    if (!(result.error in STATUS)) return reply(503, { ok: false, error: 'unavailable' })
    return refuse(result.error)
  } catch (error) {
    if (error instanceof Refusal) return refuse(error.message)
    throw error
  }
}
