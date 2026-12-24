// A bot's file, read the way a member's is: getFile resolves it and the file route downloads it through the attachments
// function's own read (file-transfer-core handleFileResolve / handleFileDownload), with the bot as the reader. Its calls
// go through chat.bot_api_call '_file_call' (the member's calls, made as the token's bot); a text document's text is the
// file service's, as it is now (edits not yet stored included), read as the bot; stored bytes are signed and counted as
// any download. One read, one permission check, one set of statuses. No platform imports, so unit tests run it.
import { type FileReadDeps, type Rpc as MemberRpc } from '../_shared/attachments-core.ts'
import { handleFileDownload, handleFileResolve } from '../_shared/file-transfer-core.ts'
import type { Envelope } from './handler.ts'

/** A file a bot reads is at most 20 MB, as Telegram's getFile says. */
export const BOT_FILE_MAX_BYTES = 20 * 1024 * 1024
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/** The member's read made for one bot (index.ts: its calls '_file_call', the document service read as it, the stores). */
export type BotFiles = (token: string, bot: string) => Promise<FileReadDeps>

/** A '_file_call' the token's bot may no longer make (revoked, disabled): answered as chat.bot_api_call answers it. */
export class BotAnswer extends Error {
  constructor(readonly answer: Envelope) { super('bot_api_call refused') }
}

/** The member's database calls as the token's bot: chat.bot_api_call '_file_call' {fn, args}; a refusal raised by the call
 * (a download budget's HINT, a reader outside the chat) comes back as the member's would. */
export function botFileRpc(rpc: MemberRpc, token: string): MemberRpc {
  return async (fn, args) => {
    const { data, error } = await rpc('bot_api_call', { p_token: token, p_method: '_file_call', p_args: { fn, args } })
    if (error) return { data: null, error }
    const answer = data as Envelope
    if (!answer.ok) throw new BotAnswer(answer)
    return { data: answer.result, error: null }
  }
}

/** Why a file has no bytes for a bot, or null when it has: the read's own status when not ready (gone, denied, expired,
 * missing with its upload's state), and a device's file ('pending', as a member's download answers it): a bot cannot ask
 * a device to upload. */
export function unavailable(row: Record<string, unknown>): string | null {
  if (row.status !== 'ready') return `${row.status ?? 'gone'}${row.upload ? ` (upload ${row.upload})` : ''}`
  return row.source === 'local' ? 'pending' : null
}

const refusal = (error_code: number, description: string): Envelope => ({ ok: false, error_code, description })

/** The file a message names, as the bot reads it. */
async function resolved(deps: FileReadDeps, bot: string, fileId: string) {
  return await handleFileResolve(deps, bot, { ref: { message_id: fileId } }) as Record<string, unknown>
}

/** getFile: what the file is, or why it has no bytes for the bot; never a file_path its download would refuse. file_id is
 * the message; file_unique_id the content's sha256 (a text document's as it is now). */
export async function getFile(deps: FileReadDeps, bot: string, fileId: string | undefined): Promise<Envelope> {
  if (!fileId || !UUID.test(fileId)) return refusal(400, 'Bad Request: invalid file_id')
  const file = await resolved(deps, bot, fileId)
  const reason = unavailable(file)
  if (reason) return refusal(400, `Bad Request: file is not available: ${reason}`)
  if (Number(file.size_bytes) > BOT_FILE_MAX_BYTES) return refusal(400, 'Bad Request: file is too big')
  return { ok: true, result: { file_id: fileId, file_unique_id: file.sha256, file_size: Number(file.size_bytes),
    file_path: encodeFilePath(`${fileId}/${typeof file.file_name === 'string' && file.file_name ? file.file_name : 'file'}`) } }
}

/** getFile's file_path as a URL path: each segment percent-encoded (a name may hold spaces, '#', '?', '%'), '/' kept. */
export const encodeFilePath = (path: string) => path.split('/').map(encodeURIComponent).join('/')

/** The file route: the bytes of the file getFile named, from the member's download (a text document: its text now). The
 * size is checked before the download is booked, so an oversized file costs no budget. */
export async function downloadFile(deps: FileReadDeps, bot: string, fileId: string): Promise<Response | Envelope> {
  if (!UUID.test(fileId)) return refusal(400, 'Bad Request: invalid file_id')
  const file = await resolved(deps, bot, fileId)
  const reason = unavailable(file)
  if (reason) return refusal(404, `Not Found: ${reason}`)
  if (Number(file.size_bytes) > BOT_FILE_MAX_BYTES) return refusal(413, 'Request Entity Too Large: too_large')
  const download = await handleFileDownload(deps, bot, { ref: { message_id: fileId }, request_id: crypto.randomUUID() }) as Record<string, unknown>
  if (download.source === 'live-document' && typeof download.text === 'string') {
    return new Response(new TextEncoder().encode(download.text), { status: 200, headers: {
      'content-type': typeof download.content_type === 'string' ? download.content_type : 'text/plain', 'cache-control': 'no-store' } })
  }
  const late = unavailable(download)
  if (late) return refusal(404, `Not Found: ${late}`)
  const response = await deps.fetch(download.url as string)
  if (!response.ok || !response.body) {
    await response.body?.cancel()
    return refusal(404, 'Not Found')
  }
  return new Response(response.body, { status: 200, headers: {
    'content-type': typeof download.content_type === 'string' ? download.content_type : 'application/octet-stream', 'cache-control': 'no-store' } })
}
