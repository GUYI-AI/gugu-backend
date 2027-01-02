// HTTP side of the Bot API (https://core.telegram.org/bots/api). No platform imports, so unit tests run it. A file is
// read as a member's is (files.ts: the attachments function's own resolve and download, as the bot); a refusal a
// member's would meet (over budget, expired, denied) gets that refusal here, in Telegram's envelope.
//
//   GET|POST …/bot-api/bot<token>/<method>   parameters in the query string, a urlencoded form or a JSON body;
//                                            sendDocument also a multipart/form-data body with the file
//   POST     …/bot-api/bot<token>/mcp        the same bot as a remote MCP connector (mcp.ts)
//   GET      …/bot-api/file/bot<token>/<file_path>   a file's bytes, file_path as getFile gave it (each segment
//            percent-encoded, as a URL path carries it; decoded here)
//   GET      …/bot-api/bot/hasPending?id=<bot id>   whether updates wait for that bot, true or false, with no token: for a
//            watcher that must hold no secret (an agent platform's hook). Nothing is read or confirmed.
//
// The envelope, method names and parameters are Telegram's (https://core.telegram.org/bots/api#making-requests):
// {"ok":true,"result":…} or {"ok":false,"error_code":n,"description":"…"[,"parameters":{"retry_after":s}]}, with the
// HTTP status equal to error_code. Methods: getMe, getUpdates, sendMessage, sendDocument, getFile, deleteWebhook. Every decision (which bot the token is,
// limits, what it may read or write) is chat.bot_api_call's; this file parses requests and shapes Telegram objects.
// deleteWebhook is answered too: libraries call it before they poll (grammY's bot.start, python-telegram-bot, Telegraf).
// sendMessage also takes to_user_ids, an agent's argument Telegram does not have: the user ids (as getUpdates gives them)
// of the members it is for; it wins over the text's mentions, and [] wakes no one. sendDocument takes the same.
// A received message has to_user_ids too: whom it is for, in the same user ids, with "*" for everyone. A message may
// name a member only there, with no "@name" in its text, so entities alone do not say whom it is for. A reply may have
// [] there and still be for the author it answers (reply_to_message.from).
// sendDocument's file is read as it arrives and streamed to the store as an upload of the bot's creator (upload.ts):
// at most the size '_upload' names, checked on Content-Length before anything is read and counted while it streams.
// This file never logs, echoes or puts the token in an error. Proxies log request paths, so the token travels outside
// the path where it can: the host's nginx moves it into the x-gugu-bot-token header (overwriting one a client sent) and
// leaves `bot` alone in the path; a stack without that nginx (local) gets the path as Telegram's clients send it.

import { type DbError, Refusal as MemberRefusal, refusalFromDb, tooLarge } from '../_shared/attachments-core.ts'
import { BotAnswer, type BotFiles, downloadFile as fileBytes, getFile as fileOf } from './files.ts'
import { handleMcp, type McpBot, ToolError } from './mcp.ts'
import { boundaryOf, MultipartError, readForm } from './multipart.ts'
import type { Waits } from './updates.ts'

export const MAX_BODY_BYTES = 64 * 1024
const TOKEN = /^[0-9]{1,15}:[A-Za-z0-9_-]{20,64}$/

export type Envelope =
  | { ok: true; result: unknown }
  | { ok: false; error_code: number; description: string; parameters?: { retry_after: number }; limit_bytes?: number }
export type Call = (token: string, method: string, args: Record<string, unknown>) => Promise<Envelope>
export type Log = (event: Record<string, string | number>) => void
/** Who a bot's document is stored for ('_upload'): its creator's account, written as the bot, at most max_bytes. */
export type UploadTarget = { account: string; as_user_id: string; max_bytes: number }
/**
 * A document's bytes as an upload of target.account (upload.ts), in steps, so that a document refused once anything is
 * held keeps nothing: `reserve` takes the staging permit (`declaredBytes` is what it holds) and returns its key; `put`
 * streams the bytes to that staging object; `register` hashes and registers them as any staged upload; `discard`
 * removes the staging object. A refusal is an attachments-core Refusal, as a member's upload gets.
 */
export type Upload = {
  reserve(target: UploadTarget, file: { declaredBytes: number; contentType: string | null }): Promise<string>
  put(key: string, bytes: ReadableStream<Uint8Array>): Promise<void>
  register(target: UploadTarget, key: string, file: { name: string; contentType: string | null }): Promise<void>
  discard(key: string): Promise<void>
}

/** A failed chat.bot_api_call. It keeps the database's code and HINT, never its message (which may quote the call);
 * its name carries the code into the error log. */
export class RpcError extends Error {
  constructor(readonly code: string | null | undefined, readonly hint: string | null | undefined) {
    super('bot_api_call failed')
    this.name = `rpc_${code ?? 'error'}`
  }
}
/** The RPC behind Call: chat.bot_api_call as service_role. */
export type Rpc = (fn: 'bot_api_call', args: Record<string, unknown>) =>
  PromiseLike<{ data: unknown; error: DbError | null }>
export function rpcCall(rpc: Rpc): Call {
  return async (token, method, args) => {
    const { data, error } = await rpc('bot_api_call', { p_token: token, p_method: method, p_args: args })
    if (error) throw new RpcError(error.code, error.hint)
    return data as Envelope
  }
}

// A bot's file read, download or upload is refused as a member's is: every refusal the member's read or upload answers
// (refusalFromDb: a download budget's HINT file_transfer_*, a reader outside the chat; the signer's, the document
// service's and the store's own), and every file-transfer refusal chat.bot_api_call raises, is answered as attachments
// answers it. A failure is not a refusal: a 500 of the member's read (a database error refusalFromDb does not know, a
// missing grant among them) and any other failure, on this route or any method, are thrown, and answered 500 with the
// database code in the log.
function memberRefusal(error: unknown): MemberRefusal | null {
  if (error instanceof RpcError && error.hint?.startsWith('file_transfer_')) {
    return refusalFromDb({ message: '', hint: error.hint, code: error.code })
  }
  return error instanceof MemberRefusal && error.status !== 500 ? error : null
}

function reply(body: Envelope): Response {
  return new Response(JSON.stringify(body), {
    status: body.ok ? 200 : body.error_code,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  })
}
const refuse = (error_code: number, description: string) => reply({ ok: false, error_code, description })
const REASONS: Record<number, string> = { 400: 'Bad Request', 403: 'Forbidden', 404: 'Not Found', 409: 'Conflict', 410: 'Gone',
  413: 'Request Entity Too Large', 429: 'Too Many Requests', 503: 'Service Unavailable' }
/** A member's refusal (attachments-core Refusal) in Telegram's shape: its status, and its code, never the database text. */
const refused = (refusal: MemberRefusal): Envelope =>
  ({ ok: false, error_code: refusal.status, description: `${REASONS[refusal.status] ?? 'Error'}: ${refusal.code}` })
class Refusal extends Error {
  constructor(readonly code: number, description: string, readonly extra?: { limit_bytes?: number }) { super(description) }
}

/** Over the document cap: 413 naming it, with limit_bytes as the attachments function names it (tooLarge). */
function documentTooLarge(limit: number): Refusal {
  // In MB to one decimal (as chat_private.bot_api_send_document says it), with the exact bytes.
  const most = limit < 1024 * 1024 ? `${limit} bytes` : `${Number((limit / (1024 * 1024)).toFixed(1))} MB (${limit} bytes)`
  const refusal = tooLarge(`Request Entity Too Large: a document is at most ${most}`, limit)
  return new Refusal(refusal.status, refusal.message, refusal.extra as { limit_bytes?: number })
}

/** A refused document upload or placement, in sentences a bot's author can act on; other refusals as any member's. */
function documentRefusal(refusal: MemberRefusal, limit: number): Refusal {
  switch (refusal.code) {
    case 'too_large': return documentTooLarge(Number(refusal.extra?.limit_bytes ?? limit))
    case 'account_storage_full':
      return new Refusal(403, 'Forbidden: the storage quota of this bot\'s creator is full; they can free space in Gugu')
    case 'group_storage_full': return new Refusal(403, 'Forbidden: this group\'s file storage is full')
    case 'denied': return new Refusal(403, 'Forbidden: this bot\'s creator can no longer store files')
    case 'global_storage_full': case 'not_configured': case 'inventory_required': case 'paused': case 'unavailable':
      return new Refusal(503, 'Service Unavailable: file storage is not available')
    default: return new Refusal(refusal.status, `${REASONS[refusal.status] ?? 'Error'}: ${refusal.code}`)
  }
}

async function readBody(request: Request): Promise<string | null> {
  const declared = Number(request.headers.get('content-length') ?? '0')
  if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) return null
  if (!request.body) return ''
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
  try { return new TextDecoder('utf-8', { fatal: true }).decode(body) } catch { throw new Refusal(400, 'Bad Request: invalid UTF-8') }
}

/** All parameters of a request: the query string, then a urlencoded form or JSON body on top. */
async function parameters(request: Request, url: URL): Promise<Record<string, unknown>> {
  const params: Record<string, unknown> = Object.fromEntries(url.searchParams)
  if (request.method !== 'POST') return params
  const text = await readBody(request)
  if (text === null) throw new Refusal(413, 'Request Entity Too Large')
  if (text === '') return params
  const type = (request.headers.get('content-type') ?? '').toLowerCase()
  if (type.startsWith('application/json')) {
    let body: unknown
    try { body = JSON.parse(text) } catch { throw new Refusal(400, 'Bad Request: invalid JSON') }
    if (typeof body !== 'object' || body === null || Array.isArray(body)) throw new Refusal(400, 'Bad Request: invalid JSON')
    return { ...params, ...body }
  }
  if (type.startsWith('application/x-www-form-urlencoded')) return { ...params, ...Object.fromEntries(new URLSearchParams(text)) }
  throw new Refusal(400, 'Bad Request: unsupported content type')
}

const scalar = (value: unknown): string | undefined =>
  value === undefined || value === null ? undefined : typeof value === 'string' ? value : typeof value === 'number' ? String(value) : undefined
/** A Boolean parameter: true/false in a JSON body, a string in a query or form. */
const flag = (value: unknown): string | undefined => typeof value === 'boolean' ? String(value) : scalar(value)

/** A JSON-serialized object parameter (form values arrive as strings, JSON bodies as objects). */
function objectParam(value: unknown): Record<string, unknown> | undefined {
  if (value === undefined || value === null || value === '') return undefined
  let parsed = value
  if (typeof value === 'string') { try { parsed = JSON.parse(value) } catch { throw new Refusal(400, 'Bad Request: can\'t parse reply parameters JSON object') } }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw new Refusal(400, 'Bad Request: can\'t parse reply parameters JSON object')
  return parsed as Record<string, unknown>
}

// ── text: Telegram formatting → gugu Markdown (https://core.telegram.org/bots/api#formatting-options) ──────────────

const MARKDOWN_SPECIAL = /[\\`*_{}[\]()#+\-.!|>~<]/g
const escapeMarkdown = (text: string) => text.replace(MARKDOWN_SPECIAL, '\\$&')
const unescapeHtml = (text: string) =>
  text.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&')

// @@@verbatim - Markdown reads no backslash escape inside a URL it links by itself, or inside code: an escape added there
// is shown to the reader and the link goes elsewhere. URLs and code are therefore written so that nothing is added.

// Where a bare URL ends: a space, <, >, a quote, a backtick or CJK punctuation, as the clients cut a member's.
const URL_END = '\\s<>"`。．，、？！：；（）【】「」『』〈〉《》'
// Brackets only in pairs that no "(" follows, so that one which closes a link's text ends the URL.
const urlBody = (char: string) => `(?:\\[(?:${char})*\\](?!\\()|${char})+`
const BARE_URL = new RegExp(`(?<![A-Za-z0-9])(?:https?://|www\\.)${urlBody(`[^\\[\\]${URL_END}]`)}`, 'gi')
/**
 * A bare URL as one link, and what follows it that is not part of it: closing punctuation and unopened brackets, as
 * GFM leaves them out. `units` are the URL's characters, an escaped one (`\.`) as one unit, so the rest comes back as
 * the sender wrote it. An http URL is an autolink in <>, whose content Markdown takes literally; a www. address has no
 * such form, so it is a link with its text escaped.
 */
function linkUrl(units: string[]): { link: string; rest: string } {
  // How many more of each closing bracket there are than of its opening one.
  const unopened: Record<string, number> = { ')': 0, ']': 0 }
  for (const unit of units) {
    const char = unit.slice(-1)
    if (char === ')' || char === ']') unopened[char]++
    else if (char === '(' || char === '[') unopened[char === '(' ? ')' : ']']--
  }
  let end = units.length
  for (; end > 0; end--) {
    const char = units[end - 1].slice(-1)
    if (unopened[char] > 0) unopened[char]--
    else if (!'?!.,:;*_~|\''.includes(char)) break
  }
  const url = units.slice(0, end).map((unit) => unit.slice(-1)).join('')
  const rest = units.slice(end).join('')
  if (/^(https?:\/\/|www\.?)$/i.test(url) || !/^(https?:\/\/|www\.)/i.test(url)) return { link: '', rest: units.join('') }
  const link = /^www\./i.test(url) ? `[${escapeMarkdown(url)}](http://${url.replace(/[()\\&]/g, '\\$&')})` : `<${url}>`
  return { link, rest }
}

/** Text to be shown as it is: every Markdown character escaped, its bare URLs left whole. */
function literalText(text: string): string {
  let out = ''
  let from = 0
  for (const match of text.matchAll(BARE_URL)) {
    const { link, rest } = linkUrl([...match[0]])
    if (!link) continue
    out += escapeMarkdown(text.slice(from, match.index)) + link + escapeMarkdown(rest)
    from = match.index + match[0].length
  }
  return out + escapeMarkdown(text.slice(from))
}

const longestRun = (text: string, char: string) =>
  (text.match(new RegExp(`${char}+`, 'g')) ?? []).reduce((longest, run) => Math.max(longest, run.length), 0)
/** `code` as a code span, fenced by more backticks than it holds. */
function codeSpan(code: string): string {
  if (code === '') return ''
  if (code.includes('\n')) return codeBlock(code, '')
  const fence = '`'.repeat(longestRun(code, '`') + 1)
  // Markdown drops one space from each end when both ends have one, so those are doubled and a backtick is set off.
  const bothSpaces = code.startsWith(' ') && code.endsWith(' ') && code.trim() !== ''
  const pad = code.startsWith('`') || code.endsWith('`') || bothSpaces ? ' ' : ''
  return `${fence}${pad}${code}${pad}${fence}`
}
function codeBlock(code: string, language: string): string {
  const fence = '`'.repeat(Math.max(3, longestRun(code, '`') + 1))
  return `\n${fence}${language}\n${code}\n${fence}\n`
}

const HTML_TAG: Record<string, string> = {
  b: '**', strong: '**', i: '*', em: '*', s: '~~', strike: '~~', del: '~~', code: '', pre: '',
  u: '', ins: '', 'tg-spoiler': '', span: '', blockquote: '',
}

/** Only http(s) and tg: links: javascript: and the like never reach a renderer. */
function allowedLink(url: string): string {
  if (!/^(https?|tg):/i.test(url.trim())) throw new Refusal(400, 'Bad Request: unsupported URL protocol')
  return url
}

function htmlToMarkdown(text: string): string {
  let out = ''
  let link: string | null = null
  // Inside <code> or <pre>: the text is gathered as it is and written out as code at the closing tag.
  let code: { tag: string; text: string; language: string } | null = null
  const endCode = () => {
    if (code) out += code.tag === 'pre' ? codeBlock(code.text, code.language) : codeSpan(code.text)
    code = null
  }
  // A "<" that no ">" follows takes the rest in one match: otherwise every "<" after the last tag scans to the end.
  for (const part of text.split(/(<[^>]*(?:>|$))/)) {
    const tag = part.endsWith('>') && /^<(\/?)([a-z-]+)([^>]*)>$/i.exec(part)
    if (!tag) {
      if (code) code.text += unescapeHtml(part)
      // A link's text is not linked again inside it.
      else out += link === null ? literalText(unescapeHtml(part)) : escapeMarkdown(unescapeHtml(part))
      continue
    }
    const [, closing, name, attrs] = tag
    const lower = name.toLowerCase()
    if (lower === 'code' || lower === 'pre') {
      if (closing) { if (code?.tag === lower) endCode(); continue }
      code ??= { tag: lower, text: '', language: '' }
      // <pre><code class="language-x">: the inner tag only names the block's language.
      code.language ||= /class\s*=\s*"language-([A-Za-z0-9+#._-]{1,32})"/i.exec(attrs)?.[1] ?? ''
      continue
    }
    if (lower === 'a') {
      if (closing) { out += link === null ? '' : `](${link})`; link = null; continue }
      const href = /href\s*=\s*"([^"]*)"/i.exec(attrs)
      link = href ? unescapeHtml(href[1]) : null
      if (link !== null) link = allowedLink(link).replace(/[()\\]/g, '\\$&')
      out += link === null ? '' : '['
      continue
    }
    if (!(lower in HTML_TAG)) throw new Refusal(400, `Bad Request: can't parse entities: unsupported start tag "${lower}"`)
    out += HTML_TAG[lower]
  }
  endCode()
  return out
}

/** MarkdownV2 and legacy Markdown differ from CommonMark only in bold (*x*), strikethrough (~x~), underline (__x__) and
 * spoiler (||x||); backslash escapes, italics, code, pre and links read the same. */
function telegramMarkdownToMarkdown(text: string, v2: boolean): string {
  // Inline links [x](url), reference definitions [x]: url and autolinks <scheme:…> carry their URL through unchanged:
  // the same protocols as HTML. Escapes are not honoured here (\\](…) is still checked): a false refusal is cheap.
  for (const link of text.matchAll(/\]\(\s*([^)\s]*)|^[ \t]{0,3}\[[^\]\n]+\]:[ \t]*<?([^\s>]+)|<([A-Za-z][A-Za-z0-9+.-]{1,31}:[^<>\s]*)>/gm)) {
    allowedLink(link[1] ?? link[2] ?? link[3])
  }
  const { marked, kept } = setApart(text, v2)
  let out = marked.replace(/(?<!\\)\*([^*\n]+?)(?<!\\)\*/g, '**$1**')
  if (v2) {
    out = out.replace(/(?<!\\)__(.+?)(?<!\\)__/g, '$1')
      .replace(/(?<!\\)~([^~\n]+?)(?<!\\)~/g, '~~$1~~')
      .replace(/(?<!\\)\|\|(.+?)(?<!\\)\|\|/g, '$1')
  }
  return out.replace(/\0(\d+)\0/g, (_, at) => kept[Number(at)])
}

// One escape, or a part no format rewrite may touch: a code block, a code span, a link's destination, an autolink, a
// reference definition. Legacy Markdown has no escapes in code.
const ESCAPE = String.raw`\\[!-/:-@[-\`{-~]`
// A character of a URL here, an escaped one as it was sent; an escaped "]" before "(" ends the URL as a bare one does.
const URL_CHAR = `(?!\\\\\\]\\\\?\\()(?:${ESCAPE})|[^\\\\[\\]${URL_END}]`
const PARTS = (v2: boolean) => new RegExp([
  String.raw`(?<block>\`\`\`(?<language>[^\n\`]*)\n(?<lines>[\s\S]*?)\n?\`\`\`)`,
  v2 ? String.raw`(?<span>\`(?<inline>(?:\\[\s\S]|[^\`\\])+)\`)` : String.raw`(?<span>\`[^\`]+\`)`,
  // A destination never runs past the next "](": every "](" starts a scan, and a long run of them would scan it all.
  String.raw`(?<destination>\]\((?:(?!\]\()(?:\\[\s\S]|[^)\\\n]))*\))`,
  String.raw`(?<angle><[A-Za-z][A-Za-z0-9+.-]{1,31}:[^<>\s]*>)`,
  String.raw`(?<definition>^[ \t]{0,3}\[[^\]\n]+\]:[^\n]*)`,
  `(?<url>(?<![A-Za-z0-9])(?:https?://|www(?:\\\\)?\\.)${urlBody(v2 ? `(?!\\|\\|)(?:${URL_CHAR})` : URL_CHAR)})`,
  `(?<escape>${ESCAPE})`,
].join('|'), 'gmi')
/**
 * Where the links' texts are, brackets inside them counted, as ranges in the order of the text. A URL there stays as it
 * is: a link holds no other link. Escaped brackets and those in code open nothing.
 */
function linkTexts(source: string): [number, number][] {
  const open: number[] = []
  const found: [number, number][] = []
  for (const { 0: token, index } of source.matchAll(/\\[\s\S]|`[^`]*`|[[\]]/g)) {
    if (token === '[') open.push(index)
    else if (token === ']') {
      const from = open.pop()
      if (from !== undefined && (source[index + 1] === '(' || source[index + 1] === '[')) found.push([from, index])
    }
  }
  const outer: [number, number][] = []
  for (const [from, to] of found.sort((a, b) => a[0] - b[0])) {
    if (!outer.length || from > outer[outer.length - 1][1]) outer.push([from, to])
  }
  return outer
}

/** The text with those parts taken out (NUL, their number, NUL; a message holds no NUL), and what goes back for each. */
function setApart(text: string, v2: boolean): { marked: string; kept: string[] } {
  const source = text.replaceAll('\0', '')
  const labels = linkTexts(source)
  const kept: string[] = []
  const keep = (part: string) => `\0${kept.push(part) - 1}\0`
  const unescaped = (code: string) => code.replace(/\\([\\`])/g, '$1')
  // The labels and the URLs both come in the order of the text: one pass over the labels serves every URL.
  let label = 0
  const inLabel = (offset: number) => {
    while (label < labels.length && labels[label][1] <= offset) label++
    return label < labels.length && offset > labels[label][0]
  }
  const marked = source.replace(PARTS(v2), (...args) => {
    const part = args[0] as string
    const offset = args[args.length - 3] as number
    const groups = args[args.length - 1] as Record<string, string | undefined>
    // Read as it is by the rewrites too: they skip what a backslash escapes.
    if (groups.escape) return part
    // MarkdownV2 escapes ` and \ inside code, where Markdown shows the backslash.
    if (v2 && groups.block && /\\[\\`]/.test(groups.lines!)) return keep(codeBlock(unescaped(groups.lines!), groups.language!).slice(1, -1))
    if (v2 && groups.span && /\\[\\`]/.test(groups.inline!)) return keep(codeSpan(unescaped(groups.inline!)))
    if (groups.url && !inLabel(offset)) {
      const { link, rest } = linkUrl(part.match(new RegExp(`${ESCAPE}|[\\s\\S]`, 'g'))!)
      return link ? keep(link) + rest : part
    }
    return keep(part)
  })
  return { marked, kept }
}

export function toMarkdown(text: string, parseMode: string | undefined): string {
  switch ((parseMode ?? '').toLowerCase()) {
    case '': return literalText(text)
    case 'markdownv2': return telegramMarkdownToMarkdown(text, true)
    case 'markdown': return telegramMarkdownToMarkdown(text, false)
    case 'html': return htmlToMarkdown(text)
    default: throw new Refusal(400, 'Bad Request: unsupported parse_mode')
  }
}

// ── rows from chat.bot_api_call → Telegram objects ──────────────────────────────────────────────────────────────────

interface Person { id: number; type: string | null; name: string; is_bot: boolean }
export interface MessageRow {
  update_id?: number; message_id: number; date: number
  chat: { id: number; kind: string; title: string | null }
  /** A topic's message: the topic's chat id (the chat is the topic itself). */
  message_thread_id?: number | null
  from: Person; content: string; content_type: string
  mentions?: Person[]; reply_to?: MessageRow | null
  /** Whom the message is for. Not on a reply_to, which is only a preview. */
  to_user_ids?: (number | '*')[]
  file?: { file_id: string; file_unique_id: string; file_size?: number | null; mime_type?: string | null; file_name?: string | null } | null
  /** A file message's caption alone, without the attachment envelope the content holds. */
  caption?: string | null
}

/** The name is the one gugu shows (a webhook's own name for its posts, a removed account's as gugu shows it). */
const user = (person: Person) => ({ id: person.id, is_bot: person.is_bot, first_name: person.name })

/** @-mentions as text_mention entities (https://core.telegram.org/bots/api#messageentity): gugu mentions name a
 * member, not a username. Offsets and lengths are UTF-16 code units, as JavaScript strings count them. */
function mentionEntities(text: string, mentions: Person[]) {
  const entities: { type: 'text_mention'; offset: number; length: number; user: ReturnType<typeof user> }[] = []
  for (const person of mentions) {
    if (!person.name) continue
    const offset = text.indexOf(`@${person.name}`)
    if (offset >= 0) entities.push({ type: 'text_mention', offset, length: person.name.length + 1, user: user(person) })
  }
  return entities.sort((a, b) => a.offset - b.offset)
}

export function telegramMessage(row: MessageRow): Record<string, unknown> {
  const text = row.file ? row.caption ?? '' : row.content
  const entities = mentionEntities(text, row.mentions ?? [])
  const message: Record<string, unknown> = {
    message_id: row.message_id, from: user(row.from),
    chat: { id: row.chat.id, type: 'supergroup', title: row.chat.title ?? '' }, date: row.date,
  }
  if (row.to_user_ids) message.to_user_ids = row.to_user_ids
  if (row.message_thread_id) { message.message_thread_id = row.message_thread_id; message.is_topic_message = true }
  if (row.file) {
    const { file_id, file_unique_id, file_name, mime_type, file_size } = row.file
    message.document = { file_id, file_unique_id, ...(file_name ? { file_name } : {}), ...(mime_type ? { mime_type } : {}),
      ...(file_size != null ? { file_size } : {}) }
    if (text) message.caption = text
    if (entities.length) message.caption_entities = entities
  } else {
    message.text = row.content
    if (entities.length) message.entities = entities
  }
  if (row.reply_to) message.reply_to_message = telegramMessage(row.reply_to)
  return message
}

// ── methods ─────────────────────────────────────────────────────────────────────────────────────────────────────────

/** The longest a getUpdates waits, whatever its timeout asks for (Telegram's own bound). */
const MAX_WAIT_SECONDS = 50

async function getUpdates(call: Call, token: string, params: Record<string, unknown>, waits: Waits | undefined,
  gone: AbortSignal): Promise<Envelope> {
  const timeout = scalar(params.timeout) ?? ''
  if (!/^([0-9]{1,9})?$/.test(timeout)) throw new Refusal(400, 'Bad Request: timeout must be a non-negative integer')
  const seconds = Math.min(Number(timeout), MAX_WAIT_SECONDS)
  const args = { offset: scalar(params.offset), limit: scalar(params.limit) }
  const answer = seconds > 0 && waits ? await longPoll(call, token, args, seconds, waits, gone) : await call(token, 'getUpdates', args)
  if (!answer.ok) return answer
  const rows = answer.result as MessageRow[]
  return { ok: true, result: rows.map((row) => ({ update_id: row.update_id, message: telegramMessage(row) })) }
}

/** Long polling: one read, then one more each time the database signals this bot (updates.ts). It listens before it
 * reads, so a message between the two is not missed. Each read is a call of its own: nothing is held while it waits.
 * Whether the wait still stands (the token, the bot, a later wait) is each read's answer, never decided here. */
async function longPoll(call: Call, token: string, args: { offset?: string; limit?: string }, seconds: number, waits: Waits,
  gone: AbortSignal): Promise<Envelope> {
  const until = Date.now() + seconds * 1000
  const me = await call(token, '_bot', {})
  if (!me.ok) return me
  const id = crypto.randomUUID()
  const wait = await waits((me.result as { user_id: string }).user_id, gone)
  try {
    let answer = await call(token, 'getUpdates', { ...args, wait: id, seconds })
    while (answer.ok && (answer.result as MessageRow[]).length === 0 && await wait.next(until)) {
      answer = await call(token, 'getUpdates', { limit: args.limit, wait: id, again: true })
    }
    return answer
  } finally {
    wait.close()
  }
}

// @name in a text, as Telegram reads a mention: an @ that does not follow a letter, digit, _, @, / or \ (so not an
// e-mail address, a URL path or an escaped \@), then letters, digits and _. Code is not read: code and pre entities,
// and in Markdown or HTML their `code`, ```pre```, <code> and <pre>. The database resolves each name to the one member
// of that display name or gugu number, and refuses it when there is none or more than one. A name with a space or
// punctuation is mentioned by text_mention or by its gugu number.
const MENTION = /(?<![\p{L}\p{N}_@/\\])@([\p{L}\p{N}_]+)/gu
const CODE: Record<string, RegExp> = {
  markdown: /```[\s\S]*?```|`[^`\n]*`/g, markdownv2: /```[\s\S]*?```|`[^`\n]*`/g,
  html: /<(code|pre)\b[^>]*>[\s\S]*?<\/\1\s*>/gi,
}
const blank = (text: string, from: number, to: number) => text.slice(0, from) + ' '.repeat(Math.max(0, to - from)) + text.slice(to)

/** Whom a text names (https://core.telegram.org/bots/api#messageentity): text_mention entities by user id, and every
 * @name in the text (a 'mention' entity is one of those). They become the message's recipients, as an agent's @. */
function mentions(text: string, entities: unknown, parseMode: string | undefined): { mention_ids: string[]; mention_names: string[] } {
  let list = entities
  if (typeof list === 'string' && list !== '') {
    try { list = JSON.parse(list) } catch { throw new Refusal(400, 'Bad Request: can\'t parse entities JSON object') }
  }
  if (list !== undefined && list !== null && list !== '' && !Array.isArray(list)) throw new Refusal(400, 'Bad Request: can\'t parse entities JSON object')
  const ids = new Set<string>()
  let read = text
  for (const entity of (Array.isArray(list) ? list : []) as { type?: unknown; offset?: unknown; length?: unknown; user?: { id?: unknown } }[]) {
    if ((entity?.type === 'code' || entity?.type === 'pre') && typeof entity.offset === 'number' && typeof entity.length === 'number') {
      read = blank(read, entity.offset, entity.offset + entity.length)
    }
    if (entity?.type !== 'text_mention') continue
    const id = entity.user?.id
    if (typeof id !== 'number' || !Number.isSafeInteger(id)) throw new Refusal(400, 'Bad Request: text_mention needs a user id')
    ids.add(String(id))
  }
  const code = CODE[(parseMode ?? '').toLowerCase()]
  if (code) for (const span of [...read.matchAll(code)]) read = blank(read, span.index, span.index + span[0].length)
  return { mention_ids: [...ids], mention_names: [...new Set([...read.matchAll(MENTION)].map((m) => m[1]))] }
}

/** to_user_ids: the recipients by the user ids the bot reads, a JSON array (or its text); [] wakes no one. Absent, the
 * database takes the mentions. Which members they are, and that they win over the mentions, the database decides. */
function recipients(value: unknown): { to_user_ids?: string[] } {
  if (value === undefined || value === null || value === '') return {}
  let list: unknown = value
  if (typeof value === 'string') { try { list = JSON.parse(value) } catch { list = undefined } }
  if (!Array.isArray(list) || !list.every((id) => (typeof id === 'number' && Number.isSafeInteger(id) && id > 0)
    || (typeof id === 'string' && /^[0-9]{1,18}$/.test(id)))) {
    throw new Refusal(400, 'Bad Request: can\'t parse to_user_ids JSON array of user ids')
  }
  return { to_user_ids: list.map(String) }
}

/** Where a message goes and whom it names, sendMessage's and sendDocument's alike: the chat, its topic, the reply
 * (reply_parameters, or the older reply_to_message_id), and the recipients from to_user_ids or the text's mentions. */
function addressed(params: Record<string, unknown>, text: string, entities: unknown) {
  return { ...place(params), ...mentions(text, entities, scalar(params.parse_mode)), ...recipients(params.to_user_ids) }
}
/** The chat, its topic and the reply: what chat_private.bot_api_addressing reads besides the recipients. */
function place(params: Record<string, unknown>) {
  return {
    chat_id: scalar(params.chat_id), message_thread_id: scalar(params.message_thread_id),
    reply_to_message_id: scalar(objectParam(params.reply_parameters)?.message_id) ?? scalar(params.reply_to_message_id),
  }
}
const answered = (answer: Envelope): Envelope => answer.ok ? { ok: true, result: telegramMessage(answer.result as MessageRow) } : answer

async function sendMessage(call: Call, token: string, params: Record<string, unknown>): Promise<Envelope> {
  const text = scalar(params.text) ?? ''
  return answered(await call(token, 'sendMessage', {
    ...addressed(params, text, params.entities), text: text === '' ? '' : toMarkdown(text, scalar(params.parse_mode)),
  }))
}

// ── sendDocument (https://core.telegram.org/bots/api#senddocument) ────────────────────────────────────────────────────

/** sendDocument's arguments but the document: the address as sendMessage's, the caption as its text. */
function documentArgs(params: Record<string, unknown>) {
  const caption = scalar(params.caption) ?? ''
  return { ...addressed(params, caption, params.caption_entities),
    caption: caption === '' ? '' : toMarkdown(caption, scalar(params.parse_mode)) }
}

/** `document` given as a string: a file_id the bot received. A link is refused: the server never fetches one. */
function fileIdOf(value: unknown): string {
  const document = scalar(value)
  if (document === undefined || document === '') throw new Refusal(400, 'Bad Request: there is no document in the request')
  if (/^attach:\/\//i.test(document)) throw new Refusal(400, `Bad Request: ${document} names no file part of this request`)
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(document)) {
    throw new Refusal(400, 'Bad Request: sending a file by URL is not supported; upload it as multipart/form-data or pass a file_id')
  }
  return document
}

const MIME = /^[a-z0-9][a-z0-9!#$&^_.+-]{0,63}\/[a-z0-9][a-z0-9!#$&^_.+-]{0,127}$/

/** Counts the bytes through it and errors past `limit`, after calling `over` (so the reader knows why it failed). */
function capped(limit: number, over: () => void) {
  let total = 0
  return new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      total += chunk.byteLength
      if (total > limit) { over(); controller.error(new Error('over the size limit')); return }
      controller.enqueue(chunk)
    },
  })
}

/**
 * A refused document's upload let go at once: the staging object removed, then its hold settled or its registration
 * dropped ('_release'). The refusal stands whatever happens here: a step that fails is logged (no key, no token) and
 * what it left is collected later: the staging object by the attachments gc (chat.attachment_expired_staging, Storage
 * staging older than a day; the bucket's lifecycle rule on OSS), the hold when it stops counting at its release time
 * (the permit's expiry plus chat.file_upload_release_bound()), a registration by the file-blob-upload-sweep job
 * (chat.file_blob_sweep, every 10 minutes, at the upload's expiry) and its unreferenced blob by the file-blob-gc-kick job.
 */
async function release(call: Call, token: string, upload: Upload, key: string, log: Log) {
  try {
    await upload.discard(key)
  } catch (error) {
    log({ fn: 'bot-api', method: 'senddocument', outcome: 'release_failed', step: 'object', error: (error as Error).name })
    return
  }
  try {
    const answer = await call(token, '_release', { staging_key: key })
    if (!answer.ok) log({ fn: 'bot-api', method: 'senddocument', outcome: 'release_failed', step: 'database', error: answer.error_code })
  } catch (error) {
    log({ fn: 'bot-api', method: 'senddocument', outcome: 'release_failed', step: 'database', error: (error as Error).name })
  }
}

/**
 * A multipart/form-data sendDocument: the file is the part named document (or the one `document=attach://<name>`
 * names, sent before it). Before any byte is read, '_upload' says whom it is stored for and the most it may be, and a
 * Content-Length over that (plus the text fields' 64 KB) is 413. While it streams, the document's bytes and the whole
 * body are counted against the same bounds. Any other file part (a thumbnail) is read and dropped.
 * Nothing is kept for a document that is refused:
 *   - When the document arrives after chat_id (in the query or an earlier field), '_address' asks
 *     chat_private.bot_api_addressing about the chat, topic and reply known so far, before a byte is stored. Refused,
 *     the document is read and dropped, and the whole request is asked again ('_check'): its refusal is the answer.
 *     (Only a topic sent after the document can make the whole request pass, where the group alone did not; that one is
 *     told to send the topic first, since its bytes are gone.)
 *   - Stored, the bytes are registered only after '_check' passes the whole request (address, caption, an addressed
 *     message). Any refusal after they are stored lets the upload go (release).
 * The write (sendDocument) still makes every check of its own.
 */
async function sendDocumentForm(request: Request, url: URL, call: Call, token: string, upload: Upload | undefined, log: Log): Promise<Envelope> {
  const boundary = boundaryOf(request.headers.get('content-type'))
  if (!boundary) throw new Refusal(400, 'Bad Request: can\'t parse the multipart/form-data body: no boundary')
  const target = await call(token, '_upload', {})
  if (!target.ok) return target
  const { account, as_user_id, max_bytes } = target.result as UploadTarget
  const declared = Number(request.headers.get('content-length') ?? NaN)
  if (Number.isSafeInteger(declared) && declared > max_bytes + MAX_BODY_BYTES) throw documentTooLarge(max_bytes)
  if (!request.body) throw new Refusal(400, 'Bad Request: there is no document in the request')
  if (!upload) throw new Error('bot-api has no document upload configured')
  const params: Record<string, unknown> = Object.fromEntries(url.searchParams)
  let staged: { key: string; name: string; contentType: string | null } | null = null
  let early: Envelope | null = null
  let over = false
  const twice = () => new MultipartError('more than one document')
  try {
    await readForm(request.body.pipeThrough(capped(max_bytes + MAX_BODY_BYTES, () => { over = true })), boundary, {
      field(part, value) {
        if (part.name === 'document' && (staged || params.document !== undefined)) throw twice()
        params[part.name] = value
      },
      async file(part, bytes) {
        const attached = typeof params.document === 'string' && /^attach:\/\//i.test(params.document) ? params.document.slice(9) : null
        if (part.name !== 'document' && part.name !== attached) return
        if (staged || early || (part.name === 'document' && params.document !== undefined)) throw twice()
        if (params.chat_id !== undefined) {
          const answer = await call(token, '_address', place(params))
          if (!answer.ok) { early = answer; return }
        }
        const type = (part.contentType ?? '').split(';')[0].trim().toLowerCase()
        const contentType = MIME.test(type) ? type : null
        const key = await upload.reserve({ account, as_user_id, max_bytes }, {
          declaredBytes: Number.isSafeInteger(declared) && declared > 0 ? Math.min(declared, max_bytes) : max_bytes, contentType,
        })
        staged = { key, name: part.filename || 'document', contentType }
        await upload.put(key, bytes.pipeThrough(capped(max_bytes, () => { over = true })))
      },
    }, { fieldBytes: MAX_BODY_BYTES })
  } catch (error) {
    // Assigned in the form's callbacks, which the compiler does not follow.
    const stored = staged as { key: string } | null
    if (stored) await release(call, token, upload, stored.key, log)
    if (over) throw documentTooLarge(max_bytes)
    if (error instanceof MultipartError) throw new Refusal(400, `Bad Request: can't parse the multipart/form-data body: ${error.message}`)
    const refusal = memberRefusal(error)
    if (refusal) throw documentRefusal(refusal, max_bytes)
    throw error
  }
  // Assigned in the form's callbacks, which the compiler does not follow.
  if (early as Envelope | null) {
    const whole = await call(token, '_check', documentArgs(params))
    if (!whole.ok) return whole
    throw new Refusal(400, 'Bad Request: the document came before the topic it goes to; send message_thread_id before the document')
  }
  const file = staged as { key: string; name: string; contentType: string | null } | null
  if (!file) return await sendDocumentCall(call, token, { ...documentArgs(params), file_id: fileIdOf(params.document) }, max_bytes)
  let answer: Envelope
  try {
    const args = documentArgs(params)
    answer = await call(token, '_check', args)
    if (answer.ok) {
      await upload.register({ account, as_user_id, max_bytes }, file.key, file)
      answer = await sendDocumentCall(call, token, { ...args, staging_key: file.key, file_name: file.name }, max_bytes)
    }
  } catch (error) {
    await release(call, token, upload, file.key, log)
    const refusal = error instanceof Refusal ? null : memberRefusal(error)
    if (refusal) throw documentRefusal(refusal, max_bytes)
    throw error
  }
  if (!answer.ok) await release(call, token, upload, file.key, log)
  return answer
}

async function sendDocumentCall(call: Call, token: string, args: Record<string, unknown>, limit: number): Promise<Envelope> {
  try {
    return answered(await call(token, 'sendDocument', args))
  } catch (error) {
    const refusal = memberRefusal(error)
    if (refusal) throw documentRefusal(refusal, limit)
    throw error
  }
}

/** A file read as the token's bot (files.ts): the bot it is ('_bot', or the refusal of its token), then the member's read
 * made for it. A refusal of the read is answered as a member's (memberRefusal); a refusal of the bot's later calls as
 * chat.bot_api_call answers it. */
async function asBot(call: Call, files: BotFiles, token: string, read: (deps: Awaited<ReturnType<BotFiles>>, bot: string) =>
  Promise<Response | Envelope>): Promise<Response | Envelope> {
  const me = await call(token, '_bot', {})
  if (!me.ok) return me
  const bot = (me.result as { user_id: string }).user_id
  try {
    return await read(await files(token, bot), bot)
  } catch (error) {
    if (error instanceof BotAnswer) return error.answer
    const refusal = memberRefusal(error)
    if (!refusal) throw error
    return refused(refusal)
  }
}

/** The connector's bot (mcp.ts): each of its reads and writes is a Bot API call of this token's. */
function mcpBot(call: Call, token: string, userId: string, waits: Waits, pending: Pending, hooks: Hooks, gone: AbortSignal): McpBot {
  const answered = <T>(answer: Envelope): T => {
    if (!answer.ok) throw new ToolError(answer.description)
    return answer.result as T
  }
  return {
    // A waiting read of one second: a short one is refused within 30 seconds of the last.
    next: async () => answered<{ update_id: number; message: Record<string, unknown> }[]>(
      await getUpdates(call, token, { timeout: '1', limit: '1' }, waits, gone))[0] ?? null,
    confirm: async (updateId) => {
      const answer = await call(token, 'getUpdates', { offset: String(updateId + 1), limit: '1' })
      // The offset is taken before the short-poll limit refuses the read that would follow it.
      if (!answer.ok && answer.error_code !== 429) throw new ToolError(answer.description)
    },
    send: async (chatId, messageId, threadId, text) => answered(await sendMessage(call, token,
      { chat_id: chatId, message_thread_id: threadId, reply_to_message_id: messageId, text })),
    pending: () => pending(token.slice(0, token.indexOf(':'))),
    listen: () => waits(userId, gone),
    hook: async (url) => answered(await hooks(userId, url)),
  }
}

/** One POST of the connector. A token the database refuses is refused before anything is read as MCP. */
async function connector(request: Request, call: Call, token: string, waits: Waits, pending: Pending, hooks: Hooks): Promise<Response> {
  if (request.method !== 'POST') return refuse(405, 'Method Not Allowed')
  const me = await call(token, '_bot', {})
  if (!me.ok) return reply(me)
  const text = await readBody(request)
  if (text === null) return refuse(413, 'Request Entity Too Large')
  let message: unknown
  try { message = JSON.parse(text) } catch { return refuse(400, 'Bad Request: invalid JSON') }
  const bot = mcpBot(call, token, (me.result as { user_id: string }).user_id, waits, pending, hooks, request.signal)
  const answer = await handleMcp(message, bot, request.signal)
  if (!answer) return new Response(null, { status: 202 })
  return new Response(JSON.stringify(answer), { headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } })
}

export const TOKEN_HEADER = 'x-gugu-bot-token'
/** The token of a `bot<token>` path segment, or of the header when the host's nginx took it out of the segment. */
function tokenOf(part: string | undefined, request: Request): string | null {
  if (part === undefined || !part.startsWith('bot')) return null
  const token = part === 'bot' ? request.headers.get(TOKEN_HEADER) ?? '' : part.slice(3)
  return TOKEN.test(token) ? token : null
}

/** …/file/bot<token>/<message id>/<name>: the bytes, if the token's bot may read that file. Every segment of the path is
 * decoded (getFile encodes them); the file is the message's, as getFile named it. */
async function downloadFile(rest: string[], token: string, call: Call, files: BotFiles, log: Log): Promise<Response> {
  let fileId: string
  try { [fileId] = rest.slice(2).map(decodeURIComponent) } catch { return refuse(400, 'Bad Request: invalid file_id') }
  const answer = await asBot(call, files, token, (deps, bot) => fileBytes(deps, bot, fileId))
  log({ fn: 'bot-api', method: 'file', outcome: answer instanceof Response ? 'ok' : answer.ok ? 'ok' : String(answer.error_code) })
  return answer instanceof Response ? answer : reply(answer)
}

/** Whether updates wait for the bot with this public id (chat.bot_api_pending). */
export type Pending = (botId: string) => Promise<boolean>
/** The webhook routine of a bot whose token was checked (chat.bot_api_wake_hook): a new key, or its address. */
export type Hooks = (userId: string, url?: string) => Promise<Envelope>

export async function handleBotApiRequest(request: Request, call: Call, files: BotFiles, log: Log = () => {},
  upload?: Upload, waits?: Waits, pending?: Pending,
  hooks?: Hooks): Promise<Response> {
  const url = new URL(request.url)
  const parts = url.pathname.split('/').filter((part) => part !== '')
  const at = parts.lastIndexOf('bot-api')
  const rest = at < 0 ? [] : parts.slice(at + 1)
  const fileToken = rest[0] === 'file' && rest.length >= 3 ? tokenOf(rest[1], request) : null
  if (fileToken) {
    if (request.method !== 'GET') return refuse(405, 'Method Not Allowed')
    return await downloadFile(rest, fileToken, call, files, log)
  }
  // The one method with no token, on the bare `bot` segment, which the host's nginx passes on as it is.
  if (rest.length === 2 && rest[0] === 'bot' && rest[1].toLowerCase() === 'haspending' && !request.headers.get(TOKEN_HEADER) && pending) {
    if (request.method !== 'GET') return refuse(405, 'Method Not Allowed')
    const id = url.searchParams.get('id') ?? ''
    return reply({ ok: true, result: /^[0-9]{1,15}$/.test(id) && await pending(id) })
  }
  // Method names are letters only: the internal ones ('_bot', '_file_call', '_upload', '_address', '_check', '_release')
  // are not reachable as methods.
  const token = rest.length === 2 ? tokenOf(rest[0], request) : null
  if (!token || !/^[A-Za-z]{1,64}$/.test(rest[1])) return refuse(404, 'Not Found')
  if (request.method !== 'GET' && request.method !== 'POST') return refuse(405, 'Method Not Allowed')
  const method = rest[1].toLowerCase()
  try {
    if (method === 'mcp' && waits && pending && hooks) {
      const response = await connector(request, call, token, waits, pending, hooks)
      log({ fn: 'bot-api', method, outcome: response.ok ? 'ok' : String(response.status) })
      return response
    }
    const form = method === 'senddocument' && request.method === 'POST' && /^multipart\/form-data/i.test(request.headers.get('content-type') ?? '')
    const params = form ? {} : await parameters(request, url)
    const answer = form ? await sendDocumentForm(request, url, call, token, upload, log)
      : method === 'getupdates' ? await getUpdates(call, token, params, waits, request.signal)
      : method === 'sendmessage' ? await sendMessage(call, token, params)
      : method === 'senddocument' ? await sendDocumentCall(call, token, { ...documentArgs(params), file_id: fileIdOf(params.document) }, 0)
      : method === 'getfile' ? await asBot(call, files, token, (deps, bot) => fileOf(deps, bot, scalar(params.file_id))) as Envelope
      : method === 'deletewebhook' ? await call(token, rest[1], { drop_pending_updates: flag(params.drop_pending_updates) })
      : await call(token, rest[1], {})
    log({ fn: 'bot-api', method, outcome: answer.ok ? 'ok' : String(answer.error_code) })
    return reply(answer)
  } catch (error) {
    if (error instanceof Refusal) {
      log({ fn: 'bot-api', method, outcome: String(error.code) })
      return reply({ ok: false, error_code: error.code, description: error.message, ...error.extra })
    }
    throw error
  }
}
