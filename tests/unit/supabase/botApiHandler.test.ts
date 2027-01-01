// bot-api HTTP contract: Telegram's request shapes in, Telegram's objects out. The database side
// (which bot a token is, limits, reads and writes) is tests/integration/service/groupBots.test.ts.
import { createHash } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { type DbError, type FileReadDeps, Refusal as MemberRefusal } from '../../../supabase/functions/_shared/attachments-core'
import { ObjectStorageError } from '../../../supabase/functions/_shared/object-storage'
import { type BotFiles, botFileRpc } from '../../../supabase/functions/bot-api/files'
import {
  handleBotApiRequest,
  rpcCall,
  telegramMessage,
  toMarkdown,
  RpcError,
  TOKEN_HEADER,
  type Envelope,
  type MessageRow,
  type Upload,
} from '../../../supabase/functions/bot-api/handler'
import type { Waits } from '../../../supabase/functions/bot-api/updates'

const TOKEN = '1234567:' + 'Ab3_-'.repeat(7) + 'x'
const BASE = `https://project.example/functions/v1/bot-api/bot${TOKEN}`

function harness(answer: Envelope = { ok: true, result: {} }) {
  const calls: Array<{ token: string; method: string; args: Record<string, unknown> }> = []
  const call = async (token: string, method: string, args: Record<string, unknown>) => { calls.push({ token, method, args }); return answer }
  const send = async (path: string, init: RequestInit = {}) => {
    const response = await handleBotApiRequest(new Request(`${BASE}/${path}`, init), call, async () => { throw new Error('no file read') })
    return { status: response.status, body: await response.json() as Record<string, unknown> }
  }
  return { calls, send }
}

const row = (over: Partial<MessageRow> = {}): MessageRow => ({
  update_id: 9001, message_id: 42, date: 1766000000,
  chat: { id: 216009, kind: 'group', title: 'Bots' },
  from: { id: 108369, type: 'human', name: 'Ann', is_bot: false },
  content: '@Helper hi', content_type: 'text',
  mentions: [{ id: 555, type: 'agent', name: 'Helper', is_bot: true }],
  ...over,
})

describe('routes and envelope', () => {
  it('answers a malformed path or token 404 without calling the database', async () => {
    const { calls } = harness()
    const response = await handleBotApiRequest(new Request('https://project.example/functions/v1/bot-api/botnope/getMe'), async () => {
      throw new Error('not called')
    }, async () => { throw new Error('not called') })
    expect(response.status).toBe(404)
    expect(await response.json()).toEqual({ ok: false, error_code: 404, description: 'Not Found' })
    expect(calls).toEqual([])
  })

  it('passes other methods through by name, and the HTTP status is the error_code', async () => {
    const { calls, send } = harness({ ok: false, error_code: 429, description: 'Too Many Requests: retry after 7', parameters: { retry_after: 7 } })
    const answer = await send('getMe')
    expect(answer).toEqual({ status: 429, body: { ok: false, error_code: 429, description: 'Too Many Requests: retry after 7', parameters: { retry_after: 7 } } })
    expect(calls).toEqual([{ token: TOKEN, method: 'getMe', args: {} }])
  })

  // The host's nginx takes the token out of the path (proxies log paths) into TOKEN_HEADER, overwriting a client's.
  it('reads the token from the header when the path segment is a bare `bot`, and from nowhere else', async () => {
    const calls: string[] = []
    const call = async (token: string, method: string): Promise<Envelope> => { calls.push(`${method}:${token}`); return { ok: true, result: {} } }
    const ask = (path: string, headers: Record<string, string> = {}) => handleBotApiRequest(
      new Request(`https://project.example/functions/v1/bot-api/${path}`, { headers }), call, async () => { throw new Error('no file read') })
    expect((await ask('bot/getMe', { [TOKEN_HEADER]: TOKEN })).status).toBe(200)
    expect(calls).toEqual([`getMe:${TOKEN}`])
    for (const [path, headers] of [['bot/getMe', {}], ['bot/getMe', { [TOKEN_HEADER]: 'nope' }], ['bot/getMe', { authorization: `Bearer ${TOKEN}` }]] as const) {
      expect((await ask(path, headers)).status, path + JSON.stringify(headers)).toBe(404)
    }
    expect(calls).toHaveLength(1)
  })
})

// A file is read as a member reads it (bot-api/files.ts over file-transfer-core): the bot the token is ('_bot'), then
// the member's calls as the bot. Here the member's calls answer from `db`, by function; the store signs and serves.
const BOT = '0b0b0b0b-0000-4000-8000-000000000001'
const M1 = '11111111-2222-4333-8444-555555555555'
const ITEM = '66666666-7777-4888-8999-000000000000'
type Answer = { data?: unknown; error?: DbError }
type Db = Partial<Record<'file_resolve_as' | 'file_transfer_download_as' | 'workspace_get_as', (args: Record<string, unknown>) => Answer>>
const blob = { status: 'ready', source: 'managed-object', sha256: 'blob-1', size_bytes: 5, file_name: 'a.txt', content_type: 'text/plain' }
const ready = { status: 'ready', bucket_id: 'oss', object_name: 'o', download_id: 'd-1', signed_at: '2026-12-18T00:00:00Z',
  expires_at: '2026-12-18T00:01:00Z', content_type: 'text/plain', size_bytes: 5 }
const fileDb: Db = { file_resolve_as: () => ({ data: blob }), file_transfer_download_as: () => ({ data: ready }) }
function reader(db: Db = fileDb, over: Partial<FileReadDeps> = {}) {
  const calls: string[] = [], fetched: string[] = [], readers: string[] = []
  const call = async (_t: string, method: string): Promise<Envelope> => {
    calls.push(method)
    return method === '_bot' ? { ok: true, result: { user_id: BOT } } : { ok: false, error_code: 404, description: 'Not Found' }
  }
  const files: BotFiles = async (_token, bot) => {
    readers.push(bot)
    return {
      userRpc: async (fn, args) => {
        calls.push(`${fn}:${JSON.stringify(args.p_ref ?? args.p_item_id)}:${args.p_as ?? args.p_as_user_id}`)
        const answer = db[fn as keyof Db]?.(args)
        if (!answer) throw new Error(`unexpected ${fn}`)
        return { data: answer.data ?? null, error: answer.error ?? null }
      },
      serviceRpc: async () => ({ data: {}, error: null }),
      storageSignedUrl: async (bucket, object) => `https://storage.example/${bucket}/${object}`,
      objects: { sign: async (name: string) => ({ url: `https://store.example/${name}`, expiresAt: '2026-12-18T00:01:00Z' }) } as never,
      fetch: async (url) => { fetched.push(url); return new Response(`bytes of ${url}`) },
      legacyDocumentLink: async () => ({ url: 'https://edge.example/document-text', expiresAt: '2026-12-18T00:01:00Z' }),
      ...over,
    }
  }
  const get = (path: string) => handleBotApiRequest(new Request(`https://project.example/functions/v1/bot-api/${path}`), call, files)
  return { calls, fetched, readers, get, call, files }
}
const message = (id = M1) => JSON.stringify({ message_id: id })
const sha256 = (text: string) => createHash('sha256').update(text).digest('hex')

describe('files', () => {
  it('serves …/file/bot<token>/<path> through the member\'s resolve and download, as the bot; the internal methods are not public', async () => {
    const { calls, fetched, readers, get } = reader()
    const got = await get(`file/bot${TOKEN}/${M1}/a.txt`)
    expect([got.status, got.headers.get('content-type'), await got.text()]).toEqual([200, 'text/plain', 'bytes of https://store.example/o'])
    expect(calls).toEqual(['_bot', `file_resolve_as:${message()}:${BOT}`, `file_transfer_download_as:${message()}:${BOT}`])
    expect([readers, fetched]).toEqual([[BOT], ['https://store.example/o']])
    for (const method of ['_bot', '_file_call', '_file']) expect((await get(`bot${TOKEN}/${method}?file_id=${M1}`)).status).toBe(404)
  })

  it('downloads …/file/bot/<path> with the token in the header, as the host\'s nginx forwards it', async () => {
    const { calls, readers, call, files } = reader()
    const got = await handleBotApiRequest(new Request(`https://project.example/functions/v1/bot-api/file/bot/${M1}/a.txt`,
      { headers: { [TOKEN_HEADER]: TOKEN } }), call, files)
    expect([got.status, await got.text()]).toEqual([200, 'bytes of https://store.example/o'])
    expect([calls[0], readers]).toEqual(['_bot', [BOT]])
    const bare = await handleBotApiRequest(new Request(`https://project.example/functions/v1/bot-api/file/bot/${M1}/a.txt`), call, files)
    expect(bare.status).toBe(404)
  })

  it('getFile resolves the file as the bot; its file_path then downloads the bytes', async () => {
    const { calls, get } = reader()
    const got = await get(`bot${TOKEN}/getFile?file_id=${M1}`)
    const body = await got.json() as { result: { file_path: string } }
    expect(body).toEqual({ ok: true, result: { file_id: M1, file_unique_id: 'blob-1', file_size: 5, file_path: `${M1}/a.txt` } })
    const bytes = await get(`file/bot${TOKEN}/${body.result.file_path}`)
    expect([bytes.status, await bytes.text()]).toEqual([200, 'bytes of https://store.example/o'])
    expect(calls.filter((c) => c === '_bot' || c.startsWith('file_'))).toEqual(['_bot', `file_resolve_as:${message()}:${BOT}`, '_bot',
      `file_resolve_as:${message()}:${BOT}`, `file_transfer_download_as:${message()}:${BOT}`])
  })

  it('getFile\'s file_path is percent-encoded per segment; the file route decodes every segment', async () => {
    const { get } = reader({ ...fileDb, file_resolve_as: () => ({ data: { ...blob, file_name: 'yatu-sample (2) #1 100%.txt' } }) })
    const got = await get(`bot${TOKEN}/getFile?file_id=${M1}`)
    const path = ((await got.json()) as { result: { file_path: string } }).result.file_path
    expect(path).toBe(`${M1}/yatu-sample%20(2)%20%231%20100%25.txt`)
    const bytes = await get(`file/bot${TOKEN}/${path}`)
    expect([bytes.status, await bytes.text()]).toEqual([200, 'bytes of https://store.example/o'])
  })

  it('a text document is its text as the file service has it now, read as the bot: getFile\'s hash and the download\'s bytes', async () => {
    const now: Array<[string, string | null]> = []
    const text = 'a,b\n中,文\n'
    const document = { status: 'ready', source: 'managed-object', live_document: true, item_id: ITEM, sha256: sha256('stored'), size_bytes: 6 }
    const db: Db = { file_resolve_as: () => ({ data: document }), file_transfer_download_as: () => ({ data: { ...document, status: 'live-document' } }),
      workspace_get_as: () => ({ data: [{ id: ITEM, kind: 'document', chat_id: 'c', filename: 't.csv', content_type: 'text/csv',
        updated_at: '2026-12-18T00:00:00Z', inline_text: 'stored' }] }) }
    const { get, fetched } = reader(db, { documentNow: async (item, asAgent) => { now.push([item, asAgent]); return { text, updatedAt: '2026-12-18T00:00:01Z' } } })
    const file = await get(`bot${TOKEN}/getFile?file_id=${M1}`)
    expect(await file.json()).toEqual({ ok: true, result: { file_id: M1, file_unique_id: sha256(text), file_size: Buffer.byteLength(text),
      file_path: `${M1}/t.csv` } })
    const got = await get(`file/bot${TOKEN}/${M1}/t.csv`)
    expect([got.status, got.headers.get('content-type'), await got.text()]).toEqual([200, 'text/csv', text])
    // The bot reads as itself (its own agent id, not another's): the deps' service-keyed read names it (download.ts).
    expect([now, fetched]).toEqual([[[ITEM, null], [ITEM, null], [ITEM, null]], []])
  })

  it('a malformed escape or a file_id that is no message id is 400, not a crash', async () => {
    const { get, calls } = reader()
    for (const path of [`file/bot${TOKEN}/%E0%A4%A/a.txt`, `file/bot${TOKEN}/m-1/a.txt`, `bot${TOKEN}/getFile?file_id=m-1`, `bot${TOKEN}/getFile`]) {
      const response = await get(path)
      expect([response.status, await response.json()]).toEqual([400, { ok: false, error_code: 400, description: 'Bad Request: invalid file_id' }])
    }
    expect(calls.filter((c) => c !== '_bot')).toEqual([])
  })

  it('a token the database refuses reads nothing', async () => {
    const call = async (): Promise<Envelope> => ({ ok: false, error_code: 401, description: 'Unauthorized' })
    const files: BotFiles = async () => { throw new Error('not read') }
    for (const path of [`file/bot${TOKEN}/${M1}/a.txt`, `bot${TOKEN}/getFile?file_id=${M1}`]) {
      const response = await handleBotApiRequest(new Request(`https://project.example/functions/v1/bot-api/${path}`), call, files)
      expect([response.status, await response.json()]).toEqual([401, { ok: false, error_code: 401, description: 'Unauthorized' }])
    }
  })
})

describe('a file with no bytes for the bot', () => {
  it('is refused by getFile and by the download with the same reason, the read\'s own status', async () => {
    for (const [row, reason] of [[{ status: 'gone' }, 'gone'], [{ status: 'denied' }, 'denied'],
      [{ status: 'missing', upload: 'pending' }, 'missing (upload pending)'], [{ ...blob, source: 'local' }, 'pending']] as const) {
      const { get, calls } = reader({ file_resolve_as: () => ({ data: row }) })
      const file = await get(`bot${TOKEN}/getFile?file_id=${M1}`)
      expect([file.status, await file.json()]).toEqual([400, { ok: false, error_code: 400, description: `Bad Request: file is not available: ${reason}` }])
      const got = await get(`file/bot${TOKEN}/${M1}/a.txt`)
      expect([got.status, await got.json()]).toEqual([404, { ok: false, error_code: 404, description: `Not Found: ${reason}` }])
      expect(calls.some((c) => c.startsWith('file_transfer_download_as'))).toBe(false)
    }
  })

  it('a download that is no longer ready when it is made answers its status', async () => {
    const { get } = reader({ ...fileDb, file_transfer_download_as: () => ({ data: { status: 'expired' } }) })
    const got = await get(`file/bot${TOKEN}/${M1}/a.txt`)
    expect([got.status, await got.json()]).toEqual([404, { ok: false, error_code: 404, description: 'Not Found: expired' }])
  })

  it('over 20 MB: getFile says too big, and the download is refused before it is booked', async () => {
    const { get, calls } = reader({ ...fileDb, file_resolve_as: () => ({ data: { ...blob, size_bytes: 20 * 1024 * 1024 + 1 } }) })
    const file = await get(`bot${TOKEN}/getFile?file_id=${M1}`)
    expect([file.status, await file.json()]).toEqual([400, { ok: false, error_code: 400, description: 'Bad Request: file is too big' }])
    const got = await get(`file/bot${TOKEN}/${M1}/a.txt`)
    expect([got.status, await got.json()]).toEqual([413, { ok: false, error_code: 413, description: 'Request Entity Too Large: too_large' }])
    expect(calls.some((c) => c.startsWith('file_transfer_download_as'))).toBe(false)
  })

  it('a link the store does not answer is 404', async () => {
    const { get } = reader(fileDb, { fetch: async () => new Response('denied', { status: 403 }) })
    expect((await get(`file/bot${TOKEN}/${M1}/a.txt`)).status).toBe(404)
  })
})

describe('refusals a member would get', () => {
  const fileUrl = `file/bot${TOKEN}/${M1}/a.txt`
  const downloadFails = (error: DbError) => reader({ ...fileDb, file_transfer_download_as: () => ({ error }) })

  it('a download over budget is 429 with the refusal code, never the database text', async () => {
    const { get } = downloadFails({ message: 'File transfer account download quota is exhausted for user-1',
      hint: 'file_transfer_account_download_full', code: 'P0001' })
    const got = await get(fileUrl)
    expect([got.status, await got.json()]).toEqual([429, { ok: false, error_code: 429, description: 'Too Many Requests: account_download_full' }])
  })

  it('every refusal of the member\'s read is answered as a member gets it; any other failure is thrown (500)', async () => {
    // An ordinary method maps nothing, not even a download hint.
    await expect(handleBotApiRequest(new Request(`${BASE}/getMe`), rpcCall(async () => ({ data: null,
      error: { message: 'x', hint: 'file_transfer_expired', code: 'P0001' } })), async () => { throw new Error('no file read') }))
      .rejects.toMatchObject({ name: 'rpc_P0001', hint: 'file_transfer_expired' })
    // A missing grant is not a bot-side 403: the member's read throws its 500, with the database code for the log.
    await expect(downloadFails({ message: 'permission denied for function file_transfer_download_as', code: '42501' }).get(fileUrl))
      .rejects.toMatchObject({ status: 500, dbCode: '42501' })
    for (const [hint, status, description] of [['file_transfer_expired', 410, 'Gone: expired'],
      ['file_transfer_denied', 403, 'Forbidden: denied'], ['file_transfer_paused', 503, 'Service Unavailable: paused'],
      ['file_transfer_unavailable', 503, 'Service Unavailable: unavailable']] as const) {
      const got = await downloadFails({ message: 'x', hint, code: 'P0001' }).get(fileUrl)
      expect([got.status, await got.json()]).toEqual([status, { ok: false, error_code: status, description }])
    }
    // A reader outside the chat, as the resolve says it.
    const { get } = reader({ file_resolve_as: () => ({ error: { message: 'not a chat you are a member of', code: '42501' } }) })
    const got = await get(`bot${TOKEN}/getFile?file_id=${M1}`)
    expect([got.status, await got.json()]).toEqual([403, { ok: false, error_code: 403, description: 'Forbidden: denied' }])
  })

  it('signing refusals keep their status', async () => {
    for (const [status, code] of [[410, 'expired'], [503, 'not_configured']] as const) {
      const { get } = reader(fileDb, { objects: { sign: async () => { throw new ObjectStorageError(status, code, 'no') } } as never })
      const got = await get(fileUrl)
      expect([got.status, ((await got.json()) as { error_code: number }).error_code]).toEqual([status, status])
    }
  })

  it('a bot refused between its calls (switched off) gets that refusal, as chat.bot_api_call gives it', async () => {
    const rpc = botFileRpc(async () => ({ data: { ok: false, error_code: 403, description: 'Forbidden: the bot is disabled by its creator' },
      error: null }), TOKEN)
    const { get } = reader(fileDb, { userRpc: rpc })
    const got = await get(fileUrl)
    expect([got.status, await got.json()]).toEqual([403, { ok: false, error_code: 403, description: 'Forbidden: the bot is disabled by its creator' }])
  })
})

describe('botFileRpc', () => {
  it('makes the member\'s call as chat.bot_api_call \'_file_call\' {fn, args}, and passes a raised refusal on as the member\'s', async () => {
    const sent: unknown[] = []
    const ok = botFileRpc(async (fn, args) => { sent.push([fn, args]); return { data: { ok: true, result: { status: 'ready' } }, error: null } }, TOKEN)
    expect(await ok('file_resolve_as', { p_ref: { message_id: M1 }, p_as: BOT })).toEqual({ data: { status: 'ready' }, error: null })
    expect(sent).toEqual([['bot_api_call', { p_token: TOKEN, p_method: '_file_call', p_args: { fn: 'file_resolve_as',
      args: { p_ref: { message_id: M1 }, p_as: BOT } } }]])
    const error = { message: 'x', hint: 'file_transfer_expired', code: 'P0001' }
    expect(await botFileRpc(async () => ({ data: null, error }), TOKEN)('file_transfer_download_as', {})).toEqual({ data: null, error })
  })
})

describe('deleteWebhook', () => {
  it('passes drop_pending_updates as text, from a JSON Boolean or a query string, so libraries can start polling', async () => {
    const { calls, send } = harness({ ok: true, result: true })
    expect((await send('deleteWebhook', { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ drop_pending_updates: false }) })).body).toEqual({ ok: true, result: true })
    await send('deleteWebhook?drop_pending_updates=true')
    await send('deleteWebhook')
    expect(calls.map((c) => [c.method, c.args])).toEqual([
      ['deleteWebhook', { drop_pending_updates: 'false' }], ['deleteWebhook', { drop_pending_updates: 'true' }],
      ['deleteWebhook', { drop_pending_updates: undefined }]])
  })
})

describe('getUpdates', () => {
  it('shapes Updates with text_mention entities', async () => {
    const { calls, send } = harness({ ok: true, result: [row()] })
    const answer = await send('getUpdates?offset=10&limit=5')
    expect(calls[0].args).toEqual({ offset: '10', limit: '5' })
    expect(answer.body).toEqual({ ok: true, result: [{ update_id: 9001, message: {
      message_id: 42, date: 1766000000, from: { id: 108369, is_bot: false, first_name: 'Ann' },
      chat: { id: 216009, type: 'supergroup', title: 'Bots' }, text: '@Helper hi',
      entities: [{ type: 'text_mention', offset: 0, length: 7, user: { id: 555, is_bot: true, first_name: 'Helper' } }],
    } }] })
  })
})

describe('getUpdates with a timeout', () => {
  // `answers` are chat.bot_api_call's for getUpdates, in order; `wakes` what each wait for a signal comes to.
  function waiting(answers: Envelope[], wakes: boolean[], me: Envelope = { ok: true, result: { user_id: 'bot-1' } }) {
    const log: unknown[] = []
    const call = async (_token: string, method: string, args: Record<string, unknown>) => {
      const { wait, ...rest } = args
      log.push([method, { ...rest, ...(wait ? { wait: typeof wait } : {}) }])
      return method === '_bot' ? me : answers.shift()!
    }
    let until = 0
    const waits: Waits = async (bot) => {
      log.push(`listen ${bot}`)
      return { next: async (at) => { until = at; log.push('wait'); return wakes.shift()! }, close: () => { log.push('close') } }
    }
    const get = async (query: string) => {
      const response = await handleBotApiRequest(new Request(`${BASE}/getUpdates${query}`), call, async () => { throw new Error('no file read') },
        undefined, undefined, waits)
      return { status: response.status, body: await response.json() as Record<string, any> }
    }
    return { log, get, seconds: (from: number) => Math.round((until - from) / 1000) }
  }
  const none: Envelope = { ok: true, result: [] }, one: Envelope = { ok: true, result: [row()] }

  it('listens, reads, and reads again when it is woken; an empty look goes on waiting', async () => {
    const { log, get } = waiting([none, none, one], [true, true])
    const answer = await get('?timeout=50&offset=7&limit=5')
    expect(answer.body.result.map((u: any) => u.update_id)).toEqual([9001])
    expect(log).toEqual([['_bot', {}], 'listen bot-1', ['getUpdates', { offset: '7', limit: '5', seconds: 50, wait: 'string' }],
      'wait', ['getUpdates', { limit: '5', again: true, wait: 'string' }], 'wait', ['getUpdates', { limit: '5', again: true, wait: 'string' }], 'close'])
  })

  it('answers at once when something is already there', async () => {
    const { log, get } = waiting([one], [])
    expect((await get('?timeout=50')).body.result).toHaveLength(1)
    expect(log).not.toContain('wait')
  })

  it('answers an empty list when the time is up, without another read (a lost signal ends so too)', async () => {
    const { log, get } = waiting([none], [false])
    expect(await get('?timeout=50')).toEqual({ status: 200, body: { ok: true, result: [] } })
    expect(log.filter((entry) => Array.isArray(entry) && entry[0] === 'getUpdates')).toHaveLength(1)
  })

  it('waits as long as asked, at most 50 seconds', async () => {
    for (const [asked, waited] of [[3, 3], [50, 50], [600, 50]]) {
      const from = Date.now(), { get, seconds } = waiting([none], [false])
      await get(`?timeout=${asked}`)
      expect(seconds(from)).toBe(waited)
    }
  })

  it('without a timeout, or with 0, it neither listens nor waits; a timeout that is no number is a 400', async () => {
    for (const query of ['', '?timeout=0', '?timeout=']) {
      const { log, get } = waiting([none], [])
      expect((await get(query)).body).toEqual({ ok: true, result: [] })
      expect(log).toEqual([['getUpdates', {}]])
    }
    for (const bad of ['-1', 'soon', '1.5']) expect((await waiting([], []).get(`?timeout=${bad}`)).status).toBe(400)
  })

  it('passes on what a later look is refused with (409, 401, 403), and listens for no unknown token', async () => {
    for (const code of [409, 401, 403]) {
      const { log, get } = waiting([none, { ok: false, error_code: code, description: 'no' }], [true])
      expect(await get('?timeout=50')).toEqual({ status: code, body: { ok: false, error_code: code, description: 'no' } })
      expect(log.at(-1)).toBe('close')
    }
    const { log, get } = waiting([], [], { ok: false, error_code: 401, description: 'Unauthorized' })
    expect((await get('?timeout=50')).status).toBe(401)
    expect(log).toEqual([['_bot', {}]])
  })
})

describe('sendMessage', () => {
  it('reads JSON or a form, takes reply_parameters.message_id, and escapes plain text into Markdown', async () => {
    const { calls, send } = harness({ ok: true, result: row({ content: 'a\\*b', mentions: [] }) })
    await send('sendMessage', { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ chat_id: 216009, text: 'a*b', reply_parameters: { message_id: 41 } }) })
    await send('sendMessage', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ chat_id: '216009', text: 'a*b', reply_parameters: '{"message_id":41}' }).toString() })
    const args = { chat_id: '216009', message_thread_id: undefined, text: 'a\\*b', reply_to_message_id: '41', mention_ids: [], mention_names: [] }
    expect(calls.map(c => c.args)).toEqual([args, args])
  })

  it('names its recipients: every @name in the text (not an e-mail address) and each text_mention by user id', async () => {
    const { calls, send } = harness({ ok: true, result: row() })
    await send('sendMessage', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({
      chat_id: 216009, message_thread_id: 216010, text: '@Helper and @张三, ask a@b.example or @108369 @Helper',
      entities: [{ type: 'text_mention', offset: 0, length: 3, user: { id: 777 } }, { type: 'bold', offset: 4, length: 3 }] }) })
    expect(calls[0].args).toMatchObject({ message_thread_id: '216010', mention_ids: ['777'], mention_names: ['Helper', '张三', '108369'] })
    await send('sendMessage', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ chat_id: '216009', text: 'hi', entities: '[{"type":"text_mention","offset":0,"length":2,"user":{"id":5}}]' }).toString() })
    expect(calls[1].args).toMatchObject({ mention_ids: ['5'], mention_names: [] })
    for (const entities of ['{', '{"type":"text_mention"}', '[{"type":"text_mention","offset":0,"length":1,"user":{}}]']) {
      const { status } = await send('sendMessage', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ chat_id: '1', text: 'x', entities }).toString() })
      expect(status, entities).toBe(400)
    }
    expect(calls).toHaveLength(2)
  })

  it('reads no mention in code, a URL path or an escaped \\@', async () => {
    const { calls, send } = harness({ ok: true, result: row() })
    const post = (body: Record<string, unknown>) => send('sendMessage', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
    await post({ chat_id: 1, text: 'see https://e.x/@user and @Ann, x@y', entities: [] })
    await post({ chat_id: 1, text: '@Ann `@code` ```\n@block\n``` \\@esc', parse_mode: 'MarkdownV2' })
    await post({ chat_id: 1, text: '@Ann <code>@c</code> <pre>@p</pre>', parse_mode: 'HTML' })
    await post({ chat_id: 1, text: '@Ann @inline', entities: [{ type: 'code', offset: 5, length: 7 }] })
    expect(calls.map(c => c.args.mention_names)).toEqual([['Ann'], ['Ann'], ['Ann'], ['Ann']])
  })

  it('passes to_user_ids (a JSON array, or its text in a form) as given, [] included; absent, none is sent', async () => {
    const { calls, send } = harness({ ok: true, result: row() })
    const post = (body: Record<string, unknown>) => send('sendMessage', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
    await post({ chat_id: 1, text: '@Ann hi', to_user_ids: [108369, '555'] })
    await post({ chat_id: 1, text: 'done', to_user_ids: [] })
    await send('sendMessage', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ chat_id: '1', text: 'done', to_user_ids: '[7]' }).toString() })
    await post({ chat_id: 1, text: 'hi' })
    expect(calls.map(c => c.args.to_user_ids)).toEqual([['108369', '555'], [], ['7'], undefined])
    expect('to_user_ids' in calls[3].args).toBe(false)
    expect(calls[0].args.mention_names).toEqual(['Ann'])
    for (const to_user_ids of ['all', '{"a":1}', [1.5], [-1], ['x'], {}]) {
      expect(await post({ chat_id: 1, text: 'x', to_user_ids }), JSON.stringify(to_user_ids)).toEqual({ status: 400,
        body: { ok: false, error_code: 400, description: 'Bad Request: can\'t parse to_user_ids JSON array of user ids' } })
    }
    expect(calls).toHaveLength(4)
  })

  it('answers the database\'s refusal as it is: its error_code is the HTTP status, its description unchanged', async () => {
    const description = 'the text the database wrote'
    const { send } = harness({ ok: false, error_code: 400, description })
    expect(await send('sendMessage', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ chat_id: 1, text: 'hi' }) }))
      .toEqual({ status: 400, body: { ok: false, error_code: 400, description } })
  })
})

describe('formatting → Markdown', () => {
  it('converts MarkdownV2, legacy Markdown and HTML', () => {
    expect(toMarkdown('*bold* _it_ ~gone~ ||secret|| __under__ \\*star\\*', 'MarkdownV2'))
      .toBe('**bold** _it_ ~~gone~~ secret under \\*star\\*')
    expect(toMarkdown('*bold* _it_', 'Markdown')).toBe('**bold** _it_')
    expect(toMarkdown('<b>x</b> &lt;y&gt; <a href="https://e.x/a(b)">l</a> <code>c</code>', 'HTML'))
      .toBe('**x** \\<y\\> [l](https://e.x/a\\(b\\)) `c`')
    expect(() => toMarkdown('<blink>x</blink>', 'HTML')).toThrow(/unsupported start tag/)
    // Only http(s) and tg: links, in every parse_mode.
    expect(toMarkdown('<a href="tg://user?id=1">u</a>', 'HTML')).toBe('[u](tg://user?id=1)')
    expect(toMarkdown('[a](https://e.x) [b][1]\n[1]: https://e.x/b', 'MarkdownV2')).toBe('[a](https://e.x) [b][1]\n[1]: https://e.x/b')
    for (const [text, mode] of [['<a href="javascript:alert(1)">x</a>', 'HTML'], ['[x](javascript:alert(1))', 'MarkdownV2'],
      ['[x](data:text/html,1)', 'Markdown'], ['<javascript:alert(1)>', 'MarkdownV2'],
      ['[x][1]\n[1]: javascript:alert(1)', 'Markdown'], ['\\\\](javascript:alert(1))', 'MarkdownV2']]) {
      expect(() => toMarkdown(text, mode), text).toThrow(/unsupported URL protocol/)
    }
    expect(() => toMarkdown('x', 'Textile')).toThrow(/unsupported parse_mode/)
  })

  // A backslash added inside a URL or code is shown to the reader, and the link goes elsewhere.
  it('adds no escape inside a bare URL', () => {
    for (const mode of [undefined, 'HTML']) {
      expect(toMarkdown('see https://e.x/a_b/c-d.html?q=[1]#f.', mode)).toBe('see <https://e.x/a_b/c-d.html?q=[1]#f>\\.')
      expect(toMarkdown('(https://e.x/a_(b)) 看 https://e.x/c_d。', mode)).toBe('\\(<https://e.x/a_(b)>\\) 看 <https://e.x/c_d>。')
      expect(toMarkdown('www.e.x/a_b!', mode)).toBe('[www\\.e\\.x/a\\_b](http://www.e.x/a_b)\\!')
    }
    expect(toMarkdown('https:// and www.', undefined)).toBe('https:// and www\\.')
    // Inside a link's text nothing is linked again.
    expect(toMarkdown('<a href="https://e.x/a_b">https://e.x/a_b</a>', 'HTML')).toBe('[https://e\\.x/a\\_b](https://e.x/a_b)')
    expect(toMarkdown('[https://e\\.x/a\\_b](https://e.x/a_b)', 'MarkdownV2')).toBe('[https://e\\.x/a\\_b](https://e.x/a_b)')
    // MarkdownV2 has a sender escape a URL's characters; the escaped full stop after it stays outside.
    expect(toMarkdown('*at https://e\\.x/a\\_b\\.*', 'MarkdownV2')).toBe('**at <https://e.x/a_b>\\.**')
    expect(toMarkdown('__https://e.x/a__b__', 'MarkdownV2')).toBe('<https://e.x/a__b>')
    expect(toMarkdown('https://e.x/__init__.py?x=a*b*c', 'Markdown')).toBe('<https://e.x/__init__.py?x=a*b*c>')
  })

  it('leaves code as it was written', () => {
    expect(toMarkdown('<code>__a__ *b* &lt;c&gt;</code> <code>a`b</code>', 'HTML')).toBe('`__a__ *b* <c>` ``a`b``')
    expect(toMarkdown('<pre><code class="language-python">x_y = 1\n```</code></pre>', 'HTML'))
      .toBe('\n````python\nx_y = 1\n```\n````\n')
    expect(toMarkdown('`__a__ *b*` ```\n__c__ ||d||\n```', 'MarkdownV2')).toBe('`__a__ *b*` ```\n__c__ ||d||\n```')
    // MarkdownV2 escapes ` and \ inside code.
    expect(toMarkdown('`a\\`b\\\\c`', 'MarkdownV2')).toBe('``a`b\\c``')
    expect(toMarkdown('```\na\\\\b\n```', 'MarkdownV2')).toBe('```\na\\b\n```')
    expect(toMarkdown('`x*y*z` *bold*', 'Markdown')).toBe('`x*y*z` **bold**')
  })

  // A link's text opens at a "[" that no backslash escapes: an escaped one holds no link, so a URL after it is one.
  it('tells an escaped bracket from a link\'s text', () => {
    expect(toMarkdown('\\[https://e\\.x/a\\_b](https://e.x/z)', 'MarkdownV2')).toBe('\\[<https://e.x/a_b>](https://e.x/z)')
    expect(toMarkdown('[a [b] https://e.x/c_d](https://e.x/z)', 'Markdown')).toBe('[a [b] https://e.x/c_d](https://e.x/z)')
    expect(toMarkdown('www.e.x][t](https://e.x/z)', 'Markdown')).toBe('[www\\.e\\.x](http://www.e.x)][t](https://e.x/z)')
    expect(toMarkdown('https://e.x/?a[0]=1&b[]=2', 'Markdown')).toBe('<https://e.x/?a[0]=1&b[]=2>')
    expect(toMarkdown('https://e.x/a\\](https://e.x/d)', 'MarkdownV2')).toBe('<https://e.x/a>\\](<https://e.x/d>)')
    expect(toMarkdown('||https://e.x/a||www.e.x', 'MarkdownV2')).toBe('<https://e.x/a>[www\\.e\\.x](http://www.e.x)')
    // A bot that sends Markdown without a parse_mode: it is shown as written, and both addresses still open.
    expect(toMarkdown('[https://e.x/a](https://e.x/b)', undefined)).toBe('\\[<https://e.x/a>\\]\\(<https://e.x/b>\\)')
    expect(toMarkdown('\\\\[https://e\\.x/a\\_b](https://e.x/a_b)', 'MarkdownV2')).toBe('\\\\[https://e\\.x/a\\_b](https://e.x/a_b)')
  })

  // A "<" that nothing closes is text; a message full of them is converted in one pass.
  it('keeps unclosed tags as text, however many there are', () => {
    expect(toMarkdown('<code>a</code> 1 < 2 <u', 'HTML')).toBe('`a` 1 \\< 2 \\<u')
    const started = performance.now()
    expect(toMarkdown('<a'.repeat(30_000), 'HTML')).toBe('\\<a'.repeat(30_000))
    expect(toMarkdown(`<${'a'.repeat(60_000)}`, 'HTML')).toBe(`\\<${'a'.repeat(60_000)}`)
    expect(performance.now() - started).toBeLessThan(1000)
  })
})

describe('Message objects', () => {
  it('a topic\'s message carries message_thread_id; a sender\'s name is the one gugu shows, never made up', () => {
    expect(telegramMessage(row({ message_thread_id: 216010 }))).toMatchObject({ message_thread_id: 216010, is_topic_message: true })
    expect(telegramMessage(row())).not.toHaveProperty('message_thread_id')
    expect(telegramMessage(row({ content: 'are you there', to_user_ids: [555, '*'] }))).toMatchObject({ to_user_ids: [555, '*'] })
    expect(telegramMessage(row())).not.toHaveProperty('to_user_ids')
    expect(telegramMessage(row({ from: { id: 1, type: null, name: 'Deploys', is_bot: true } })).from).toEqual({ id: 1, is_bot: true, first_name: 'Deploys' })
  })

  it('a file message carries document (name, type, size) + caption; a reply carries reply_to_message', () => {
    expect(telegramMessage(row({ content: 'look', mentions: [], file: { file_id: 'f:1', file_unique_id: 'u' },
      reply_to: row({ message_id: 40, content: 'q', mentions: [] }) }))).toMatchObject({
      document: { file_id: 'f:1', file_unique_id: 'u' }, reply_to_message: { message_id: 40, text: 'q' },
    })
  })

  // #25 defect: the document kept only its two ids, and the caption was the whole attachment envelope.
  it('the document carries file_name, mime_type and file_size; caption is the caption alone, its mentions over it', () => {
    const envelope = '[附件] notes.txt (text/plain)\n[Size] 5\n[Kind] file\n[Caption]\n@Helper see'
    const message = telegramMessage(row({ content: envelope, caption: '@Helper see',
      file: { file_id: 'f:1', file_unique_id: 'u', file_size: 5, mime_type: 'text/plain', file_name: 'notes.txt' } }))
    expect(message.document).toEqual({ file_id: 'f:1', file_unique_id: 'u', file_name: 'notes.txt', mime_type: 'text/plain', file_size: 5 })
    expect(message.caption).toBe('@Helper see')
    expect(message.caption_entities).toEqual([{ type: 'text_mention', offset: 0, length: 7, user: { id: 555, is_bot: true, first_name: 'Helper' } }])
    expect(message).not.toHaveProperty('text')
    // No caption: none, never the envelope.
    expect(telegramMessage(row({ content: '[附件] a.bin (application/octet-stream)', caption: null, mentions: [],
      file: { file_id: 'f:2', file_unique_id: 'v', file_size: 3, mime_type: null, file_name: null } }))).toEqual(expect.not.objectContaining({ caption: expect.anything() }))
  })
})

// ── sendDocument ──────────────────────────────────────────────────────────────────────────────────────────────────────

const CAP = 1000
const TARGET = { account: 'acct-creator', as_user_id: 'bot-agent', max_bytes: CAP }
const sent = { ok: true, result: row({ content: '[附件] a.txt', caption: 'hi', file: { file_id: 'm-9', file_unique_id: 'sha', file_size: 3, mime_type: 'text/plain', file_name: 'a.txt' } }) } as Envelope

/** A multipart body as libraries send it; parts in order, a file part as {name, filename, type, bytes}. */
function form(parts: Array<[string, string] | { name: string; filename: string; type?: string; bytes: Uint8Array }>, boundary = 'xYz--b0undary') {
  const enc = new TextEncoder()
  const chunks: Uint8Array[] = []
  for (const part of parts) {
    if (Array.isArray(part)) chunks.push(enc.encode(`--${boundary}\r\nContent-Disposition: form-data; name="${part[0]}"\r\n\r\n${part[1]}\r\n`))
    else {
      chunks.push(enc.encode(`--${boundary}\r\nContent-Disposition: form-data; name="${part.name}"; filename="${part.filename}"\r\n`
        + `Content-Type: ${part.type ?? 'application/octet-stream'}\r\n\r\n`), part.bytes, enc.encode('\r\n'))
    }
  }
  chunks.push(enc.encode(`--${boundary}--\r\n`))
  const body = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0))
  chunks.reduce((at, c) => { body.set(c, at); return at + c.length }, 0)
  return { body, type: `multipart/form-data; boundary=${boundary}` }
}

/** A body sent chunked (no Content-Length) in `size` pieces; `pulled` counts what the handler read. */
function chunked(bytes: Uint8Array, size = 64) {
  const state = { pulled: 0 }
  let at = 0
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (at >= bytes.length) { controller.close(); return }
      const piece = bytes.slice(at, at + size); at += piece.length; state.pulled += piece.length
      controller.enqueue(piece)
    },
  }, { highWaterMark: 0 })
  return { stream, state }
}

const KEY = 'staging/acct-creator/00000000-0000-4000-8000-000000000001'
const methods = (h: { calls: Array<{ method: string }> }) => h.calls.map(c => c.method)
const sentDocument = (h: { calls: Array<{ method: string; args: Record<string, unknown> }> }) => h.calls.find(c => c.method === 'sendDocument')!.args

function documentHarness(answers: Record<string, Envelope | (() => never)> = {}) {
  const calls: Array<{ method: string; args: Record<string, unknown> }> = []
  const uploads: Array<{ target: unknown; name: string | null; contentType: string | null; declaredBytes: number; text: string }> = []
  const discarded: string[] = []
  const events: Array<Record<string, string | number>> = []
  const call = async (_t: string, method: string, args: Record<string, unknown>): Promise<Envelope> => {
    calls.push({ method, args })
    const answer = answers[method] ?? (method === '_upload' ? { ok: true, result: TARGET } : sent)
    return typeof answer === 'function' ? answer() : answer
  }
  let refuse: Error | null = null
  let discardFails = false
  let reserved: { target: unknown; contentType: string | null; declaredBytes: number } | null = null
  const upload: Upload = {
    async reserve(target, file) {
      if (refuse) throw refuse
      reserved = { target, contentType: file.contentType, declaredBytes: file.declaredBytes }
      return KEY
    },
    async put(_key, bytes) {
      const chunks: Uint8Array[] = []
      const reader = bytes.getReader()
      for (;;) { const { done, value } = await reader.read(); if (done) break; chunks.push(value) }
      uploads.push({ ...reserved!, name: null, text: new TextDecoder().decode(Buffer.concat(chunks)) })
    },
    async register(_target, _key, file) { uploads[uploads.length - 1].name = file.name },
    async discard(key) {
      if (discardFails) throw new TypeError('storage unreachable for ' + key)
      discarded.push(key)
    },
  }
  const send = async (init: RequestInit & { query?: string }) => {
    const response = await handleBotApiRequest(new Request(`${BASE}/sendDocument${init.query ?? ''}`, { method: 'POST', ...init,
      ...(init.body instanceof ReadableStream ? { duplex: 'half' } : {}) } as RequestInit), call, async () => { throw new Error('no file read') }, (e) => events.push(e), upload)
    return { status: response.status, body: await response.json() as Record<string, any> }
  }
  return { calls, uploads, discarded, events, send, refuseWith: (error: Error) => { refuse = error },
    failDiscard: () => { discardFails = true } }
}
const multipart = (f: { body: Uint8Array; type: string }) => ({ body: f.body, headers: { 'content-type': f.type } })
const bytes = (text: string) => new TextEncoder().encode(text)

describe('sendDocument', () => {
  it('streams the document part as the creator\'s upload; fields before and after it are its arguments, as sendMessage\'s', async () => {
    const h = documentHarness()
    const got = await h.send(multipart(form([['chat_id', '216009'], ['caption', 'see *this* @Ann'],
      { name: 'document', filename: 'notes.txt', type: 'text/plain; charset=utf-8', bytes: bytes('a\r\n--xYz-not-it\r\nb') },
      ['reply_parameters', '{"message_id":41}'], ['parse_mode', 'MarkdownV2'], ['to_user_ids', '[108369]']])))
    expect(got.status).toBe(200)
    expect(got.body.result).toMatchObject({ message_id: 42, document: { file_id: 'm-9', file_name: 'a.txt', mime_type: 'text/plain', file_size: 3 }, caption: 'hi' })
    // chat_id came before the document: its address is asked first; the whole request before the bytes are registered.
    expect(methods(h)).toEqual(['_upload', '_address', '_check', 'sendDocument'])
    expect(h.calls[1].args).toEqual({ chat_id: '216009', message_thread_id: undefined, reply_to_message_id: undefined })
    expect(h.calls[2].args).toEqual({ ...sentDocument(h), staging_key: undefined, file_name: undefined })
    expect(h.uploads).toEqual([{ target: TARGET, name: 'notes.txt', contentType: 'text/plain', declaredBytes: expect.any(Number), text: 'a\r\n--xYz-not-it\r\nb' }])
    expect(h.discarded).toEqual([])
    expect(sentDocument(h)).toEqual({ chat_id: '216009', message_thread_id: undefined, reply_to_message_id: '41',
      caption: 'see **this** @Ann', mention_ids: [], mention_names: ['Ann'], to_user_ids: ['108369'],
      staging_key: 'staging/acct-creator/00000000-0000-4000-8000-000000000001', file_name: 'notes.txt' })
  })

  it('takes the file attach://<name> names, reads and drops a thumbnail, and refuses two documents', async () => {
    const h = documentHarness()
    const got = await h.send(multipart(form([['chat_id', '216009'], ['document', 'attach://f1'],
      { name: 'thumbnail', filename: 't.jpg', type: 'image/jpeg', bytes: bytes('thumb') },
      { name: 'f1', filename: 'r.pdf', type: 'application/pdf', bytes: bytes('%PDF') }])))
    expect(got.status).toBe(200)
    expect(h.uploads.map(u => [u.name, u.text])).toEqual([['r.pdf', '%PDF']])
    const twice = await documentHarness().send(multipart(form([['chat_id', '1'],
      { name: 'document', filename: 'a', bytes: bytes('1') }, { name: 'document', filename: 'b', bytes: bytes('2') }])))
    expect(twice).toEqual({ status: 400, body: { ok: false, error_code: 400,
      description: 'Bad Request: can\'t parse the multipart/form-data body: more than one document' } })
    const broken = await documentHarness().send({ body: bytes('--b\r\nnot a header\r\n\r\nx'), headers: { 'content-type': 'multipart/form-data; boundary=b' } })
    expect(broken.status).toBe(400)
  })

  it('a file_id (JSON, form or a text part) is sent by reference: no upload; a URL is refused, never fetched', async () => {
    const h = documentHarness()
    expect((await h.send({ body: JSON.stringify({ chat_id: 216009, document: '6f1c2f7e-1111-4222-8333-944455556666',
      reply_parameters: { message_id: 7 } }), headers: { 'content-type': 'application/json' } })).status).toBe(200)
    expect((await h.send(multipart(form([['chat_id', '216009'], ['document', '6f1c2f7e-1111-4222-8333-944455556666']])))).status).toBe(200)
    expect(h.calls.filter(c => c.method === 'sendDocument').map(c => [c.args.file_id, c.args.staging_key, c.args.reply_to_message_id]))
      .toEqual([['6f1c2f7e-1111-4222-8333-944455556666', undefined, '7'], ['6f1c2f7e-1111-4222-8333-944455556666', undefined, undefined]])
    expect(h.uploads).toEqual([])
    const url = { ok: false, error_code: 400, description: 'Bad Request: sending a file by URL is not supported; upload it as multipart/form-data or pass a file_id' }
    const refused = documentHarness()
    expect(await refused.send({ body: JSON.stringify({ chat_id: 1, document: 'https://example.com/a.pdf' }), headers: { 'content-type': 'application/json' } }))
      .toEqual({ status: 400, body: url })
    expect(await refused.send(multipart(form([['chat_id', '1'], ['document', 'http://example.com/a.pdf']])))).toEqual({ status: 400, body: url })
    expect(refused.calls.map(c => c.method)).toEqual(['_upload'])
    expect(await documentHarness().send({ body: JSON.stringify({ chat_id: 1 }), headers: { 'content-type': 'application/json' } }))
      .toEqual({ status: 400, body: { ok: false, error_code: 400, description: 'Bad Request: there is no document in the request' } })
  })

  it('a Content-Length over the cap is 413 with limit_bytes before any byte is read or stored', async () => {
    const h = documentHarness()
    const { stream, state } = chunked(new Uint8Array(CAP * 3))
    const got = await h.send({ body: stream, headers: { 'content-type': 'multipart/form-data; boundary=b', 'content-length': String(CAP + 64 * 1024 + 1) } })
    expect(got).toEqual({ status: 413, body: { ok: false, error_code: 413,
      description: 'Request Entity Too Large: a document is at most 1000 bytes', limit_bytes: CAP } })
    expect(state.pulled).toBe(0)
    expect(h.uploads).toEqual([])
    expect(h.calls.map(c => c.method)).toEqual(['_upload'])
  })

  it('chunked with no Content-Length: the stream is cut at the cap (+ one chunk read), 413, nothing sent', async () => {
    const h = documentHarness()
    const f = form([['chat_id', '216009'], { name: 'document', filename: 'big.bin', bytes: new Uint8Array(CAP * 50) }])
    const { stream, state } = chunked(f.body, 64)
    const got = await h.send({ body: stream, headers: { 'content-type': f.type } })
    expect(got.status).toBe(413)
    expect(got.body.limit_bytes).toBe(CAP)
    expect(state.pulled).toBeLessThan(CAP + 64 * 4 + 200)
    // The bytes stored before the cut are let go: the staging object removed, the hold settled.
    expect(methods(h)).toEqual(['_upload', '_address', '_release'])
    expect(h.calls[2].args).toEqual({ staging_key: KEY })
    expect(h.discarded).toEqual([KEY])
    // At the cap exactly it goes through, reserving the cap (no Content-Length to go by).
    const fits = documentHarness()
    const exact = form([['chat_id', '216009'], { name: 'document', filename: 'cap.bin', bytes: new Uint8Array(CAP).fill(97) }])
    expect((await fits.send({ body: chunked(exact.body, 100).stream, headers: { 'content-type': exact.type } })).status).toBe(200)
    expect(fits.uploads.map(u => [u.text.length, u.declaredBytes])).toEqual([[CAP, CAP]])
  })

  it('answers refusals in sentences: storage full, group full, creator gone, storage off; disabled bot as the database says', async () => {
    const cases: Array<[Error, number, string]> = [
      [new MemberRefusal(429, 'account_storage_full', 'x'), 403, 'Forbidden: the storage quota of this bot\'s creator is full; they can free space in Gugu'],
      [new MemberRefusal(403, 'denied', 'x'), 403, 'Forbidden: this bot\'s creator can no longer store files'],
      [new MemberRefusal(503, 'not_configured', 'x'), 503, 'Service Unavailable: file storage is not available'],
      [new MemberRefusal(413, 'too_large', 'x', undefined, { limit_bytes: 800 }), 413, 'Request Entity Too Large: a document is at most 800 bytes'],
    ]
    for (const [error, status, description] of cases) {
      const h = documentHarness()
      h.refuseWith(error)
      const got = await h.send(multipart(form([['chat_id', '1'], { name: 'document', filename: 'a', bytes: bytes('1') }])))
      expect([got.status, got.body.description]).toEqual([status, description])
    }
    const fail = (hint: string) => () => { throw new RpcError('P0001', hint) }
    const group = documentHarness({ sendDocument: fail('file_transfer_group_storage_full') as never })
    expect((await group.send(multipart(form([['chat_id', '1'], { name: 'document', filename: 'a', bytes: bytes('1') }])))).body)
      .toEqual({ ok: false, error_code: 403, description: 'Forbidden: this group\'s file storage is full' })
    const disabled = documentHarness({ _upload: { ok: false, error_code: 403, description: 'Forbidden: the bot is disabled by its creator' } })
    expect(await disabled.send(multipart(form([['chat_id', '1'], { name: 'document', filename: 'a', bytes: bytes('1') }]))))
      .toEqual({ status: 403, body: { ok: false, error_code: 403, description: 'Forbidden: the bot is disabled by its creator' } })
    expect(disabled.uploads).toEqual([])
  })

  it('chat_id before the document: an address the bot cannot use is refused before anything is reserved or stored', async () => {
    const member = { ok: false as const, error_code: 403, description: 'Forbidden: bot is not a member of the chat' }
    const h = documentHarness({ _address: member, _check: member })
    const doc = form([['chat_id', '216009'], ['reply_parameters', '{"message_id":5}'],
      { name: 'document', filename: 'a.bin', bytes: new Uint8Array(4000) }, ['caption', 'hi']])
    expect(await h.send(multipart(doc))).toEqual({ status: 403, body: member })
    // The address known before the document, then the whole request (its answer is the refusal); nothing reserved.
    expect(methods(h)).toEqual(['_upload', '_address', '_check'])
    expect(h.calls[1].args).toEqual({ chat_id: '216009', message_thread_id: undefined, reply_to_message_id: '5' })
    expect(h.calls[2].args).toMatchObject({ chat_id: '216009', reply_to_message_id: '5', caption: 'hi' })
    expect([h.uploads, h.discarded]).toEqual([[], []])
    // Passed whole only because a topic came after the document: its bytes are gone, so it is told to send the topic first.
    const late = documentHarness({ _address: { ok: false, error_code: 400, description: 'Bad Request: message to be replied not found' } })
    const after = await late.send(multipart(form([['chat_id', '216009'], ['reply_parameters', '{"message_id":5}'],
      { name: 'document', filename: 'a.bin', bytes: bytes('x') }, ['message_thread_id', '216010']])))
    expect(after).toEqual({ status: 400, body: { ok: false, error_code: 400, description:
      'Bad Request: the document came before the topic it goes to; send message_thread_id before the document' } })
    expect([late.uploads, methods(late)]).toEqual([[], ['_upload', '_address', '_check']])
  })

  it('a refusal once the bytes are stored lets them go: before registering (chat_id after the document) and after', async () => {
    const unaddressed = { ok: false as const, error_code: 400,
      description: 'Name the members you need a response from in to_user_ids; to just inform without waking anyone, pass [].' }
    const h = documentHarness({ _check: unaddressed })
    expect(await h.send(multipart(form([{ name: 'document', filename: 'a.bin', bytes: bytes('abc') }, ['chat_id', '216009']]))))
      .toEqual({ status: 400, body: unaddressed })
    expect(methods(h)).toEqual(['_upload', '_check', '_release'])
    expect([h.uploads.map(u => u.name), h.discarded]).toEqual([[null], [KEY]])
    // The write refuses after registering (its own checks): let go too, and its answer stands.
    const raced = { ok: false as const, error_code: 403, description: 'Forbidden: bot is not a member of the chat' }
    const late = documentHarness({ sendDocument: raced })
    expect(await late.send(multipart(form([['chat_id', '1'], { name: 'document', filename: 'a', bytes: bytes('1') }]))))
      .toEqual({ status: 403, body: raced })
    expect(methods(late)).toEqual(['_upload', '_address', '_check', 'sendDocument', '_release'])
    expect([late.uploads.map(u => u.name), late.discarded]).toEqual([['a'], [KEY]])
    // A failure of the write (not a refusal) lets go as well, and is still the 500 it was.
    const broken = documentHarness({ sendDocument: (() => { throw new RpcError('XX000', null) }) as never })
    await expect(broken.send(multipart(form([['chat_id', '1'], { name: 'document', filename: 'a', bytes: bytes('1') }])))).rejects.toThrow('bot_api_call failed')
    expect(broken.discarded).toEqual([KEY])
  })

  it('a release that fails is logged (no key, no token) and the original refusal is still the answer', async () => {
    const unaddressed = { ok: false as const, error_code: 400, description: 'Name the members you need a response from in to_user_ids; to just inform without waking anyone, pass [].' }
    const objectFails = documentHarness({ _check: unaddressed })
    objectFails.failDiscard()
    const request = () => multipart(form([{ name: 'document', filename: 'a.bin', bytes: bytes('abc') }, ['chat_id', '216009']]))
    expect(await objectFails.send(request())).toEqual({ status: 400, body: unaddressed })
    // The staging object could not be removed: the hold is not settled (it would say the object is gone).
    expect(methods(objectFails)).toEqual(['_upload', '_check'])
    expect(objectFails.events).toEqual([
      { fn: 'bot-api', method: 'senddocument', outcome: 'release_failed', step: 'object', error: 'TypeError' },
      { fn: 'bot-api', method: 'senddocument', outcome: '400' }])
    const databaseFails = documentHarness({ _check: unaddressed, _release: { ok: false, error_code: 500, description: 'x' } })
    expect(await databaseFails.send(request())).toEqual({ status: 400, body: unaddressed })
    expect(databaseFails.events[0]).toEqual({ fn: 'bot-api', method: 'senddocument', outcome: 'release_failed', step: 'database', error: 500 })
    const thrown = documentHarness({ _check: unaddressed, _release: (() => { throw new RpcError('57014', null) }) as never })
    expect(await thrown.send(request())).toEqual({ status: 400, body: unaddressed })
    expect(thrown.events[0]).toEqual({ fn: 'bot-api', method: 'senddocument', outcome: 'release_failed', step: 'database', error: 'rpc_57014' })
    expect(JSON.stringify([objectFails.events, databaseFails.events, thrown.events])).not.toMatch(/acct-creator|staging|1234567/)
  })

  it('logs method and outcome only: never the token, a key or the account', async () => {
    const h = documentHarness()
    await h.send(multipart(form([['chat_id', '1'], { name: 'document', filename: 'a', bytes: bytes('1') }])))
    await h.send({ body: JSON.stringify({ chat_id: 1, document: 'https://x.example/a' }), headers: { 'content-type': 'application/json' } })
    expect(h.events).toEqual([{ fn: 'bot-api', method: 'senddocument', outcome: 'ok' }, { fn: 'bot-api', method: 'senddocument', outcome: '400' }])
    expect(JSON.stringify(h.events)).not.toMatch(/acct-creator|staging|1234567/)
  })
})


describe('bot-api hasPending', () => {
  const noCall = async () => { throw new Error('no token method') }
  const noFiles = async () => { throw new Error('no file read') }
  const ask = async (query: string, init?: RequestInit) => {
    const asked: string[] = []
    const response = await handleBotApiRequest(new Request(`https://project.example/functions/v1/bot-api/bot/hasPending${query}`, init),
      noCall, noFiles, undefined, undefined, undefined, async (id) => { asked.push(id); return id === '7' })
    return { status: response.status, body: await response.json(), asked }
  }

  it('answers true or false for a public id, with no token', async () => {
    expect(await ask('?id=7')).toEqual({ status: 200, body: { ok: true, result: true }, asked: ['7'] })
    expect(await ask('?id=8')).toEqual({ status: 200, body: { ok: true, result: false }, asked: ['8'] })
  })

  it('answers false without asking for anything that is not an id, and reads nothing on another method', async () => {
    for (const query of ['', '?id=', '?id=abc', '?id=7:secret', `?id=${'1'.repeat(16)}`]) {
      expect(await ask(query)).toEqual({ status: 200, body: { ok: true, result: false }, asked: [] })
    }
    expect(await ask('?id=7', { method: 'POST' })).toMatchObject({ status: 405, asked: [] })
  })
})
