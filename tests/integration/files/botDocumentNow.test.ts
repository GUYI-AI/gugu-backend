// A group bot reads a text document the way a member does (20261220220000, bot-api/files.ts): through the attachments
// function's own download (file-transfer-core), whose text is the file service's now, read here with the service key as
// the bot (services/files: a service-keyed GET /:id reads as the agent it names, and nothing else). So an edit a member
// typed that is not stored yet is in the bot's download, as it is in the member's; the read stores it first.
import { createHash, randomUUID } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import type { FileReadDeps, Rpc } from '../../../supabase/functions/_shared/attachments-core.ts'
import { documentNowVia } from '../../../supabase/functions/_shared/document-service.ts'
import { handleFileDownload } from '../../../supabase/functions/_shared/file-transfer-core.ts'
import { botFileRpc } from '../../../supabase/functions/bot-api/files.ts'
import { handleBotApiRequest } from '../../../supabase/functions/bot-api/handler.ts'
import { Fixture, SUBPROTOCOL, editFile, filesConfig, getFile, machine, openPage, startFiles, startIssuer, waitFor, type Issuer, type Running } from './support.ts'

let fx: Fixture
let issuer: Issuer
let svc: Running
let chat: string, owner: string, member: string, outsider: string
let bot: { agent_user_id: string; token: string }
let service: string
const sha256 = (text: string) => createHash('sha256').update(text).digest('hex')

/** One call as `user` (authenticated, their claims), committed. */
async function as<T>(user: string | null, sql: string, args: unknown[]): Promise<T[]> {
  await fx.admin.query('BEGIN')
  try {
    if (user) {
      await fx.admin.query('SET LOCAL ROLE authenticated')
      await fx.admin.query("SELECT set_config('request.jwt.claims',$1,true)", [JSON.stringify({ sub: user, role: 'authenticated' })])
    }
    const { rows } = await fx.admin.query(sql, args)
    await fx.admin.query('COMMIT')
    return rows as T[]
  } catch (error) {
    await fx.admin.query('ROLLBACK')
    throw error
  }
}
/** A PostgREST-like call: `fn` with named args, its error in PostgREST's shape. */
const rpcAs = (user: string | null): Rpc => async (fn, args) => {
  const names = Object.keys(args)
  try {
    const rows = await as<{ v: unknown }>(user, `SELECT ${fn === 'workspace_get_as' ? 'to_jsonb(r)' : 'r'} AS v FROM chat.${fn}(${
      names.map((name, i) => `${name}=>$${i + 1}`).join(',')}) r`, names.map((name) => args[name]))
    return { data: fn === 'workspace_get_as' ? rows.map((row) => row.v) : rows[0]?.v, error: null }
  } catch (error) {
    const e = error as { message: string; code?: string; hint?: string; detail?: string }
    return { data: null, error: { message: e.message, code: e.code, hint: e.hint, details: e.detail } }
  }
}
const legacyDocumentLink = async () => ({ url: 'https://edge.test/document-text', expiresAt: '2026-12-20T00:00:00Z' })
const unused = async () => { throw new Error('a document has no object') }

/** The bot's read as bot-api makes it (download.ts): chat.bot_api_call '_file_call' as the bot, the file service with the
 * service key as the bot. */
const botRead = async (_token: string, agent: string): Promise<FileReadDeps> => ({
  userRpc: botFileRpc(rpcAs(null), bot.token), serviceRpc: rpcAs(null), storageSignedUrl: unused, fetch: unused,
  documentNow: documentNowVia(svc.url, `Bearer ${service}`, agent), legacyDocumentLink,
})
const botApi = async (token: string, method: string) => (await as<{ r: { ok: boolean } }>(null, 'SELECT chat.bot_api_call($1,$2,$3) AS r',
  [token, method, {}]))[0]!.r as never
const bots = (path: string) => handleBotApiRequest(new Request(`https://project.example/functions/v1/bot-api/${path}`), botApi, botRead)

beforeAll(async () => {
  fx = new Fixture()
  await fx.connect()
  issuer = await startIssuer()
  // The service holds the platform's key set as the edge does (EC + oct): members' ES256 sign-ins and the HS256 service
  // key verify by the one set. Edits stay in the service until a read stores them: nothing is stored on a timer here.
  svc = await startFiles(filesConfig(await fx.filesLogin(), issuer.jwksUrl,
    { jwks: issuer.keySet, jwksUrl: null, debounceMs: 600_000, maxDebounceMs: 600_000 }))
  owner = await fx.person('Bot document owner')
  member = await fx.person('Bot document member')
  outsider = await fx.person('Bot document outsider')
  chat = await fx.group(owner, [member])
  ;[bot] = await as<{ agent_user_id: string; token: string }>(owner, 'SELECT * FROM identity.create_group_bot($1,$2)', [chat, 'Reader'])
  service = await issuer.mint('', { role: 'service_role', hs256: true })
})
afterAll(async () => {
  try {
    await svc?.close()
    await issuer?.close()
    if (chat) await fx.admin.query('DELETE FROM chat.chats WHERE id=$1', [chat])
    if (bot) {
      await fx.admin.query('DELETE FROM identity.bot_tokens WHERE agent_user_id=$1', [bot.agent_user_id])
      await fx.admin.query('DELETE FROM identity.users WHERE id=$1', [bot.agent_user_id])
    }
  } finally {
    await fx?.cleanup()
  }
})

describe('a group bot\'s text document is the member\'s download, as it is now', () => {
  it('an edit not stored yet is in the bot\'s getFile and download, and the member downloads the same text', async () => {
    const stored = `# Notes ${randomUUID()}\n\nstored line\n`
    const item = await fx.file(chat, member, 'notes.md', 'text/markdown', stored)
    const message = randomUUID()
    await as(member, 'SELECT chat.attachment_share(p_item_id=>$1,p_message_id=>$2,p_chat_id=>$3,p_sender_user_id=>$4)', [item, message, chat, member])

    // The member types; the service holds the edit and has stored nothing yet.
    const { epoch } = (await fx.row(item))!
    const m = machine(svc.url, await issuer.mint(member))
    const page = openPage(m, item, epoch)
    await page.synced
    page.doc.getText('content').insert(stored.length, 'typed, not stored yet\n')
    const now = `${stored}typed, not stored yet\n`
    expect(await waitFor(() => svc.service.hocuspocus.documents.get(`${item}@${epoch}`)?.getText('content').toString() === now)).toBeGreaterThanOrEqual(0)
    expect((await fx.row(item))!.inline_text).toBe(stored)

    const file = await bots(`bot${bot.token}/getFile?file_id=${message}`)
    expect([file.status, await file.json()]).toEqual([200, { ok: true, result: { file_id: message, file_unique_id: sha256(now),
      file_size: Buffer.byteLength(now), file_path: `${message}/notes.md` } }])
    const download = await bots(`file/bot${bot.token}/${message}/notes.md`)
    expect([download.status, download.headers.get('content-type'), await download.text()]).toEqual([200, 'text/markdown', now])
    // The read stored the edit first, as a member's does.
    expect((await fx.row(item))!.inline_text).toBe(now)

    const memberDownload = await handleFileDownload({ userRpc: rpcAs(member), serviceRpc: rpcAs(null), storageSignedUrl: unused, fetch: unused,
      documentNow: documentNowVia(svc.url, `Bearer ${await issuer.mint(member)}`), legacyDocumentLink },
    member, { ref: { message_id: message }, request_id: randomUUID() }) as Record<string, unknown>
    expect(memberDownload).toMatchObject({ status: 'ready', source: 'live-document', text: now, sha256: sha256(now) })
    page.close()
    m.socket.destroy()
  })
})

describe('the file service: a read with the service key is the agent\'s own, and only a read', () => {
  it('reads as the agent it names, decided as that agent\'s read; nothing else opens', async () => {
    const item = await fx.file(chat, member, 'plain.md', 'text/markdown', 'seed\n')
    expect(await getFile(svc.url, service, item, bot.agent_user_id)).toMatchObject({ status: 200, body: { text: 'seed\n' } })
    // An agent with no seat in the file's chat, or no agent named: not found / not a credential, as for anyone.
    expect((await getFile(svc.url, service, item, outsider)).status).toBe(404)
    expect(await getFile(svc.url, service, item)).toEqual({ status: 401, body: { error: 'bad-credential' } })
    // No write, no WebSocket.
    expect((await editFile(svc.url, service, item, 'seed', 'changed', bot.agent_user_id)).status).toBe(401)
    const socket = await new Promise<string>((resolve) => {
      const ws = new WebSocket(svc.url.replace('http', 'ws'), [SUBPROTOCOL, `bearer.${service}`, `as.${bot.agent_user_id}`])
      ws.onopen = () => { ws.close(); resolve('open') }
      ws.onerror = () => resolve('refused')
    })
    expect(socket).toBe('refused')
    // A service-role token not signed by a key of the set, symmetric or not.
    for (const hs256 of [true, false]) {
      expect((await getFile(svc.url, await issuer.mint('', { role: 'service_role', foreign: true, hs256 }), item, bot.agent_user_id)).status).toBe(401)
    }
    expect((await fx.row(item))!.inline_text).toBe('seed\n')
  })
})
