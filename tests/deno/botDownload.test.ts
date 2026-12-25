// bot-api's file read wiring (supabase/functions/bot-api/download.ts): a Storage-backed file is signed on SUPABASE_URL,
// not the public origin, because bot-api fetches the link itself (a self-hosted edge container may not reach the public
// address); the member's calls go through chat.bot_api_call '_file_call' as the token's bot; a text document is read
// from the file service with the service key, as the bot. A Deno test: the store it builds imports the OSS SDK.
import { botFiles } from '../../supabase/functions/bot-api/download.ts'
import { handleBotApiRequest } from '../../supabase/functions/bot-api/handler.ts'
import { Refusal } from '../../supabase/functions/_shared/attachments-core.ts'

const assert = (ok: unknown, message: string) => { if (!ok) throw Error(message) }
const TOKEN = '1234567:' + 'Ab3_-'.repeat(7) + 'x'
const BOT = '0b0b0b0b-0000-4000-8000-000000000001'
const MESSAGE = '11111111-2222-4333-8444-555555555555'
const call = async (_token: string, method: string) => method === '_bot'
  ? { ok: true as const, result: { user_id: BOT } } : { ok: false as const, error_code: 404, description: 'Not Found' }
const ready = { status: 'ready', bucket_id: 'oss', object_name: 'ab/abc', download_id: 'd-1', signed_at: '2026-12-18T00:00:00Z',
  expires_at: '2026-12-18T00:01:00Z', content_type: 'text/plain', size_bytes: 5 }
// chat.bot_api_call as the service client answers it: '_file_call' {fn, args}, the member's call made as the bot.
const fileCalls = (answers: Record<string, unknown>, sent: unknown[] = []) => async (fn: string, args: Record<string, unknown>) => {
  if (fn === 'legacy_document_lease_key') return { data: 'lease-key', error: null }
  if (fn !== 'bot_api_call') return { data: {}, error: null }
  sent.push(args)
  const call = (args.p_args as { fn: string }).fn
  return { data: { ok: true, result: answers[call] }, error: null }
}
const capabilities = (list: string[]) => async () => ({ data: { capabilities: list }, error: null })

// First: the document service's capability is read once a minute per worker, and the cases after it read blobs.
Deno.test('a text document is read from the file service with the service key, as the bot: its text now', async () => {
  const env = (key: string) => ({ SUPABASE_SERVICE_ROLE_KEY: 'service-key', GUGU_FILES_URL: 'http://files:18320/' } as Record<string, string>)[key] ?? ''
  const item = '66666666-7777-4888-8999-000000000000'
  const document = { status: 'ready', source: 'managed-object', live_document: true, item_id: item, sha256: 's', size_bytes: 6 }
  const row = [{ id: item, kind: 'document', chat_id: 'c', filename: 't.md', content_type: 'text/markdown', updated_at: '2026-12-18T00:00:00Z',
    inline_text: 'stored' }]
  const asked: string[] = []
  const real = globalThis.fetch
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const headers = new Headers(init?.headers)
    asked.push(`${input} ${headers.get('authorization')} ${headers.get('x-gugu-as-agent')}`)
    return new Response(JSON.stringify({ text: 'edited, not stored yet', updatedAt: '2026-12-18T00:00:01Z' }))
  }) as typeof fetch
  try {
    const files = botFiles({ service: { storage: {} } as never, url: 'http://kong:8000', env, bucketReads: new Map(), capabilities: capabilities(['collab_files']),
      serviceRpc: fileCalls({ file_resolve_as: document, file_transfer_download_as: { ...document, status: 'live-document' }, workspace_get_as: row }),
      fetch: async () => { throw Error('a document has no object') } })
    const response = await handleBotApiRequest(new Request(`https://project.example/functions/v1/bot-api/file/bot${TOKEN}/${MESSAGE}/t.md`), call, files)
    const body = await response.text()
    assert(response.status === 200 && body === 'edited, not stored yet', `the text now: ${response.status} ${body}`)
  } finally {
    globalThis.fetch = real
  }
  assert(asked.length === 2 && asked.every((line) => line === `http://files:18320/${item} Bearer service-key ${BOT}`),
    `the file service read with the service key as the bot: ${asked}`)
})

Deno.test('a Storage-backed bot download is signed on SUPABASE_URL and fetched from there, its calls made as the bot', async () => {
  const env = (key: string) => ({ SUPABASE_SERVICE_ROLE_KEY: 'service', GUGU_PUBLIC_SUPABASE_URL: 'https://public.example' } as Record<string, string>)[key] ?? ''
  const signed: string[] = [], fetched: string[] = [], sent: unknown[] = []
  const service = { storage: { from: (bucket: string) => ({ createSignedUrl: async (object: string, seconds: number) => {
    signed.push(`${bucket}/${object}/${seconds}`)
    return { data: { signedUrl: `http://kong:8000/storage/v1/object/sign/${bucket}/${object}?token=t` }, error: null }
  } }) } } as never
  const files = botFiles({ service, url: 'http://kong:8000', env, bucketReads: new Map(), capabilities: capabilities([]),
    serviceRpc: fileCalls({ file_resolve_as: { status: 'ready', source: 'managed-object', sha256: 's', size_bytes: 5 },
      file_transfer_download_as: ready }, sent), fetch: async (url) => { fetched.push(url); return new Response('bytes') } })
  const response = await handleBotApiRequest(new Request(`https://project.example/functions/v1/bot-api/file/bot${TOKEN}/${MESSAGE}/a.txt`), call, files)
  assert(response.status === 200 && await response.text() === 'bytes', 'the fetched bytes are answered')
  assert(JSON.stringify(signed) === JSON.stringify(['attachments/ab/abc/60']), `signed in the attachments bucket for 60 s: ${signed}`)
  assert(JSON.stringify(fetched) === JSON.stringify(['http://kong:8000/storage/v1/object/sign/attachments/ab/abc?token=t']),
    `fetched on SUPABASE_URL, not the public origin: ${fetched}`)
  const made = sent.map((args) => { const a = args as { p_token: string; p_method: string; p_args: { fn: string; args: { p_as: string } } }
    return `${a.p_token === TOKEN}:${a.p_method}:${a.p_args.fn}:${a.p_args.args.p_as}` })
  assert(JSON.stringify(made) === JSON.stringify([`true:_file_call:file_resolve_as:${BOT}`, `true:_file_call:file_transfer_download_as:${BOT}`]),
    `the member's calls, made as the token's bot: ${made}`)
})

Deno.test('a grant the installation lacks, met while signing, is a 500 for the bot, never a member refusal', async () => {
  const env = (key: string) => ({ SUPABASE_SERVICE_ROLE_KEY: 'service' } as Record<string, string>)[key] ?? ''
  const answers = fileCalls({ file_resolve_as: { status: 'ready', source: 'managed-object', sha256: 's', size_bytes: 5 }, file_transfer_download_as: ready })
  const files = botFiles({ service: { storage: {} } as never, url: 'http://kong:8000', env, bucketReads: new Map(), capabilities: capabilities([]),
    serviceRpc: async (fn, args) => fn === 'file_transfer_settings'
      ? { data: null, error: { message: 'permission denied for function file_transfer_settings', code: '42501' } } : await answers(fn, args),
    fetch: async () => { throw Error('not fetched') } })
  const answered = await handleBotApiRequest(new Request(`https://project.example/functions/v1/bot-api/file/bot${TOKEN}/${MESSAGE}/a.txt`), call, files)
    .then((response) => `answered ${response.status}`, (error: unknown) => error)
  assert(answered instanceof Refusal && answered.status === 500 && answered.dbCode === '42501',
    `thrown for bot-api's 500, with the database code for its log: ${answered}`)
})
