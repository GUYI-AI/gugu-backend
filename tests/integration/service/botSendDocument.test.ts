import { createClient } from '@supabase/supabase-js'
import { createHash, randomUUID } from 'node:crypto'
import { Client } from 'pg'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { supabaseObjectStorage } from '../../../supabase/functions/_shared/attachment-object-storage'
import { refusalFromDb } from '../../../supabase/functions/_shared/attachments-core'
import { WORKSPACE_TEXT_MAX_BYTES, workspaceTextKind } from '../../../supabase/functions/_shared/document-import-core'
import { type BotFiles, botFileRpc } from '../../../supabase/functions/bot-api/files'
import { handleBotApiRequest, rpcCall, type Upload } from '../../../supabase/functions/bot-api/handler'
import { botUpload } from '../../../supabase/functions/bot-api/upload'

// 20261220210000_bot_api_send_document: sendDocument. A bot's file is an upload of its creator written as the bot, placed
// in 附件 and sent in one transaction; a file_id is sent again only when the bot reads it. The first suite is the deployed
// path (the bot-api handler, its upload streamed to the fixture's Storage, the database through the Data API), so its rows
// are committed and removed after; the second runs each case in one transaction, rolled back.
type Envelope = { ok: boolean; result?: any; error_code?: number; description?: string; limit_bytes?: number }
let db: Client
const api = process.env.GUGU_INTEGRATION_SUPABASE_URL ?? ''
const serviceKey = process.env.GUGU_INTEGRATION_SERVICE_ROLE_KEY ?? ''
const textFiles = { maxBytes: WORKSPACE_TEXT_MAX_BYTES,
  classify: (name: string, bytes: Uint8Array, documentType: string | null = null) => workspaceTextKind(name, documentType, bytes) }
const LIMITS = { inventory_ready: true,
  storage_global_bytes: 1e12, storage_account_bytes: 1e12, storage_group_bytes: 1e12,
  download_global_bytes: 1e12, download_account_bytes: 1e12, download_group_bytes: 1e12,
  // A Supabase Storage store signs uploads for 2 hours, and the permit must last as long.
  upload_permit_seconds: 7200, upload_edge_seconds: 400, upload_sign_seconds: 900, upload_inflight_seconds: 600,
  sign_window_seconds: 60, sign_account_count: 100, sign_group_count: 100, download_log_window_seconds: 3600,
  download_log_since: '2000-01-01T00:00:00Z', file_max_bytes: 26214400 }
const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex')
const noFiles: BotFiles = async () => { throw new Error('no file read here') }

/** A multipart/form-data body; a file part is {name, filename, type, bytes}. */
function form(parts: Array<[string, string] | { name: string; filename: string; type: string; bytes: Uint8Array }>) {
  const boundary = 'gugu-' + randomUUID()
  const chunks: Buffer[] = []
  for (const part of parts) {
    if (Array.isArray(part)) chunks.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${part[0]}"\r\n\r\n${part[1]}\r\n`))
    else chunks.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${part.name}"; filename="${part.filename}"\r\n`
      + `Content-Type: ${part.type}\r\n\r\n`), Buffer.from(part.bytes), Buffer.from('\r\n'))
  }
  chunks.push(Buffer.from(`--${boundary}--\r\n`))
  return { body: Buffer.concat(chunks), type: `multipart/form-data; boundary=${boundary}` }
}

beforeAll(async () => {
  const url = new URL(process.env.GUGU_INTEGRATION_DATABASE_URL ?? '')
  if (!['postgres:', 'postgresql:'].includes(url.protocol) || !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)) {
    throw new Error('sendDocument requires the disposable loopback database')
  }
  db = new Client({ connectionString: url.href }); await db.connect()
})
afterAll(async () => { await db?.end() })

describe('sendDocument over the deployed path: the handler, the fixture\'s Storage and Data API', () => {
  it('a bot\'s document is stored for its creator and sent; another bot receives it with name, type, size and caption, and downloads the same bytes', async () => {
    const endpoint = new URL(api)
    expect(endpoint.hostname).toBe('127.0.0.1')
    expect(Boolean(serviceKey)).toBe(true)
    const owner = randomUUID(), group = randomUUID()
    const before = (await db.query("SELECT settings FROM chat.file_transfer_limits WHERE scope='global' AND scope_id='*'")).rows[0]?.settings
    try {
      await db.query(`INSERT INTO auth.users(id,aud,role,email,created_at,updated_at) VALUES($1,'authenticated','authenticated',$2,now(),now())`,
        [owner, `${owner}@send-document.invalid`])
      await db.query("INSERT INTO chat.chats(id,kind,name,creator_user_id) VALUES($1,'group','Docs',$2)", [group, owner])
      await db.query("INSERT INTO chat.chat_members(chat_id,user_id,role) VALUES($1,$2,'owner')", [group, owner])
      await db.query(`INSERT INTO chat.file_transfer_limits(scope,scope_id,settings) VALUES('global','*',$1)
        ON CONFLICT(scope,scope_id) DO UPDATE SET settings=EXCLUDED.settings`, [LIMITS])
      await db.query('BEGIN')
      await db.query("SELECT set_config('request.jwt.claims',$1,true), set_config('role','authenticated',true)", [JSON.stringify({ sub: owner, role: 'authenticated' })])
      const sender = (await db.query("SELECT * FROM identity.create_group_bot($1,'Sender')", [group])).rows[0]
      const reader = (await db.query("SELECT * FROM identity.create_group_bot($1,'Reader')", [group])).rows[0]
      await db.query('COMMIT')
      const chat = String((await db.query('SELECT public_id FROM chat.chats WHERE id=$1', [group])).rows[0].public_id)

      const service = createClient(api, serviceKey, { db: { schema: 'chat' }, auth: { persistSession: false, autoRefreshToken: false } })
      const serviceRpc = async (fn: string, args: Record<string, unknown>) => {
        const { data, error, status } = await service.rpc(fn, args)
        return { data, error: error ? { message: error.message, hint: error.hint, code: error.code, details: error.details, status } : null }
      }
      const signStorage = async (bucket: string, object: string, seconds: number) => {
        const { data, error } = await service.storage.from(bucket).createSignedUrl(object, seconds)
        if (error || !data?.signedUrl) throw new Error('Could not sign a Storage download')
        return data.signedUrl
      }
      const objects = supabaseObjectStorage({ url: api, serviceKey, bucket: 'attachments', fetch: (input, init) => fetch(input, init),
        signDownload: (key, seconds) => signStorage('attachments', key, seconds) })
      const upload: Upload = botUpload({ serviceRpc, objects: () => objects, textFiles })
      // The reader's download is a member's read made as the bot (bot-api files.ts), on this Storage.
      const files: BotFiles = async (token) => ({ userRpc: botFileRpc(serviceRpc, token), serviceRpc, storageSignedUrl: signStorage,
        objects, fetch: (input) => fetch(input) })
      const call = rpcCall((fn, args) => service.rpc(fn, args))
      const bot = async (token: string, path: string, init: RequestInit = {}) => {
        const response = await handleBotApiRequest(new Request(`${api}/functions/v1/bot-api/${path.replace('<t>', `bot${token}`)}`, init), call, files, () => {}, upload)
        return response
      }

      // 3 MiB of bytes that are not text, sent with a caption to the reader, by multipart/form-data.
      const bytes = new Uint8Array(3 * 1024 * 1024).map((_, i) => (i * 7919) % 251)
      const sent = form([['chat_id', chat], ['caption', 'quarterly *report*'], ['parse_mode', 'MarkdownV2'],
        ['to_user_ids', JSON.stringify([reader.gugu_number])],
        { name: 'document', filename: 'report.bin', type: 'application/octet-stream', bytes }])
      const answer = await bot(sender.token, '<t>/sendDocument', { method: 'POST', body: sent.body, headers: { 'content-type': sent.type } })
      const body = await answer.json() as Envelope
      expect([answer.status, body.ok]).toEqual([200, true])
      expect(body.result).toMatchObject({ from: { is_bot: true, first_name: 'Sender' }, caption: 'quarterly **report**',
        document: { file_name: 'report.bin', mime_type: 'application/octet-stream', file_size: bytes.length, file_unique_id: sha256(bytes) } })
      // The folder file is the bot's, in 附件; the bytes count against its creator (the upload is the creator's).
      const placed = (await db.query(`SELECT w.created_by, w.filename, p.filename AS folder, u.uploader, b.size_bytes
          FROM chat.messages m JOIN chat.workspace_items w ON w.id = m.file_item_id JOIN chat.workspace_items p ON p.id = w.parent_id
          JOIN chat.file_blobs b ON b.id = w.blob_id JOIN chat.file_blob_uploads u ON u.blob_id = b.id
         WHERE m.chat_id = $1 AND m.sender_user_id = $2`, [group, sender.agent_user_id])).rows
      expect(placed).toEqual([{ created_by: sender.agent_user_id, filename: 'report.bin', folder: '附件', uploader: owner, size_bytes: String(bytes.length) }])

      const updates = await (await bot(reader.token, '<t>/getUpdates', { method: 'POST' })).json() as Envelope
      const update = updates.result.find((u: any) => u.message.document)
      expect(update.message).toMatchObject({ caption: 'quarterly **report**',
        document: { file_id: body.result.document.file_id, file_name: 'report.bin', mime_type: 'application/octet-stream',
          file_size: bytes.length, file_unique_id: sha256(bytes) } })
      expect(update.message).not.toHaveProperty('text')
      const file = await (await bot(reader.token, `<t>/getFile?file_id=${update.message.document.file_id}`)).json() as Envelope
      expect(file.result).toMatchObject({ file_size: bytes.length, file_unique_id: sha256(bytes) })
      const fetched = await bot(reader.token, `file/<t>/${file.result.file_path}`)
      expect(fetched.status).toBe(200)
      expect(sha256(new Uint8Array(await fetched.arrayBuffer()))).toBe(sha256(bytes))

      // Refused once its bytes are in Storage (chat_id after the document, no recipients): the staging object is removed
      // and the hold settled; nothing of it is left.
      const left = async () => (await db.query(`SELECT
          (SELECT count(*)::int FROM storage.objects WHERE bucket_id = 'attachments' AND name LIKE $2) AS objects,
          (SELECT count(*)::int FROM chat.file_blob_uploads u WHERE u.uploader = $1 AND u.message_id IS NULL) AS registered,
          (SELECT count(*)::int FROM chat.file_transfer_uploads t JOIN chat.file_transfer_reservations r ON r.id = t.reservation_id
            WHERE t.account_id = $1 AND r.state IN ('reserved', 'issued')) AS holds,
          chat.file_transfer_usage('upload', 'account', $1)::text AS usage`, [owner, `staging/${owner}/%`])).rows[0]
      const beforeRefusal = await left()
      const unaddressed = form([{ name: 'document', filename: 'late.bin', type: 'application/octet-stream', bytes }, ['chat_id', chat]])
      const lateAnswer = await bot(sender.token, '<t>/sendDocument', { method: 'POST', body: unaddressed.body, headers: { 'content-type': unaddressed.type } })
      expect([lateAnswer.status, (await lateAnswer.json() as Envelope).description]).toEqual([400,
        'Name the members you need a response from in to_user_ids; to just inform without waking anyone, pass [].'])
      expect(await left()).toEqual(beforeRefusal)

      // Over the cap (the installation's file_max_bytes here, 25 MiB), sent chunked: cut while it streams, 413, nothing sent.
      const cap = LIMITS.file_max_bytes
      const big = form([['chat_id', chat], ['to_user_ids', '[]'],
        { name: 'document', filename: 'big.bin', type: 'application/octet-stream', bytes: new Uint8Array(cap + 1) }])
      let at = 0
      const chunked = new ReadableStream<Uint8Array>({ pull(controller) {
        if (at >= big.body.length) { controller.close(); return }
        controller.enqueue(big.body.subarray(at, at + 65536)); at += 65536
      } })
      const refused = await bot(sender.token, '<t>/sendDocument', { method: 'POST', body: chunked, headers: { 'content-type': big.type }, duplex: 'half' } as RequestInit)
      expect([refused.status, await refused.json()]).toEqual([413, { ok: false, error_code: 413,
        description: `Request Entity Too Large: a document is at most 25 MB (${cap} bytes)`, limit_bytes: cap }])
      expect(at).toBeLessThan(cap + 64 * 1024 + 4 * 65536)
      // The bytes stored before the cut are let go too.
      expect(await left()).toEqual(beforeRefusal)
      expect((await db.query('SELECT count(*)::int AS n FROM chat.messages WHERE chat_id=$1 AND sender_user_id=$2',
        [group, sender.agent_user_id])).rows[0].n).toBe(1)
    } finally {
      await db.query('ROLLBACK').catch(() => {})
      await db.query('RESET ROLE')
      if (before) await db.query("UPDATE chat.file_transfer_limits SET settings=$1 WHERE scope='global' AND scope_id='*'", [before])
      else await db.query("DELETE FROM chat.file_transfer_limits WHERE scope='global' AND scope_id='*'")
      // Every row this case committed is removed, not only its chat and account: its uploads' permits and holds, the
      // download its reader made, the blob it stored with its storage ledger row, and the objects in Storage. Left
      // behind, they count against the installation-wide quotas of the suites that run after this one in the same group.
      const uploads = (await db.query('SELECT staging_key, reservation_id, blob_id FROM chat.file_transfer_uploads WHERE account_id=$1', [owner])).rows
      const blobs = (await db.query(`SELECT b.id, b.object_name FROM chat.file_blobs b WHERE b.id IN
          (SELECT blob_id FROM chat.file_blob_uploads WHERE uploader=$1 UNION SELECT blob_id FROM chat.file_transfer_uploads WHERE account_id=$1)`,
        [owner])).rows
      const reservations = [...uploads.map((u) => u.reservation_id), ...(await db.query(
        "SELECT id FROM chat.file_transfer_reservations WHERE kind='download' AND chat_id=$1", [group])).rows.map((r) => r.id)]
      await db.query('DELETE FROM chat.chats WHERE id=$1', [group])
      await db.query('DELETE FROM chat.file_blob_uploads WHERE uploader=$1', [owner])
      await db.query('DELETE FROM chat.file_transfer_uploads WHERE account_id=$1', [owner])
      await db.query('DELETE FROM chat.file_transfer_observations WHERE reservation_id = ANY($1::uuid[])', [reservations])
      await db.query('DELETE FROM chat.file_transfer_reservations WHERE id = ANY($1::uuid[])', [reservations])
      await db.query('DELETE FROM chat.file_transfer_storage WHERE blob_id = ANY($1::uuid[])', [blobs.map((b) => b.id)])
      await db.query('DELETE FROM chat.file_blobs WHERE id = ANY($1::uuid[])', [blobs.map((b) => b.id)])
      const objects = [...uploads.map((u) => u.staging_key), ...blobs.map((b) => b.object_name)]
      if (objects.length) {
        const { error } = await createClient(api, serviceKey, { auth: { persistSession: false, autoRefreshToken: false } })
          .storage.from('attachments').remove(objects)
        if (error) throw new Error('Could not remove the case\'s Storage objects')
      }
      await db.query('SELECT identity.erase_human_account($1)', [owner]).catch(() => {})
    }
  })
})

describe('sendDocument in the database (one transaction per case)', () => {
  let owner: string, member: string, group: string, other: string
  async function admin() { await db.query('RESET ROLE') }
  async function as(user: string) {
    await db.query('SET LOCAL ROLE authenticated')
    await db.query("SELECT set_config('request.jwt.claims',$1,true)", [JSON.stringify({ sub: user, role: 'authenticated' })])
  }
  async function createBot(name: string, chat = group, by = owner) {
    await as(by)
    const row = (await db.query('SELECT * FROM identity.create_group_bot($1,$2)', [chat, name])).rows[0]
    await admin()
    return row as { agent_user_id: string; gugu_number: number; token: string }
  }
  const apiCall = async (token: string, method: string, args: Record<string, unknown> = {}): Promise<Envelope> =>
    (await db.query('SELECT chat.bot_api_call($1,$2,$3) AS r', [token, method, args])).rows[0].r
  // The upload as bot-api makes it, the store aside (staged: key → bytes): the permit reserved as the creator writing as
  // the bot (chat.attachments_call_for, so the creator's checks and quota), then the blob registered under that permit
  // as registerStaged registers it (file_blob_register, file_managed_upload_registered).
  const staged = new Map<string, Buffer>()
  const service = async <T>(work: () => Promise<T>) => {
    await db.query('SAVEPOINT bot_upload')
    try {
      await db.query('SET LOCAL ROLE service_role')
      const result = await work()
      await db.query('RELEASE SAVEPOINT bot_upload'); await admin()
      return result
    } catch (error) {
      await db.query('ROLLBACK TO SAVEPOINT bot_upload'); await admin()
      const e = error as { message: string; hint?: string; code?: string; detail?: string }
      throw refusalFromDb({ message: e.message, hint: e.hint, code: e.code, details: e.detail })
    }
  }
  const upload: Upload = {
    reserve: (target, file) => service(async () => {
      const callFor = (fn: string, args: Record<string, unknown>) =>
        db.query('SELECT chat.attachments_call_for($1,$2,$3) AS r', [target.account, fn, args]).then((r) => r.rows[0].r)
      const args = { p_chat: null, p_as: target.as_user_id, p_bytes: file.declaredBytes, p_content_type: file.contentType }
      await callFor('file_managed_upload_prepare', args)
      return (await callFor('file_managed_upload_as', { ...args, p_id: randomUUID() })).staging_key as string
    }),
    async put(key, bytes) {
      const chunks: Uint8Array[] = []
      for await (const chunk of bytes as unknown as AsyncIterable<Uint8Array>) chunks.push(chunk)
      staged.set(key, Buffer.concat(chunks))
    },
    register: (target, key, file) => service(async () => {
      const bytes = staged.get(key)!
      await db.query('SELECT * FROM chat.file_blob_register($1,$2,$3,$4,$5,NULL,NULL)',
        [target.account, key, sha256(bytes), bytes.length, file.contentType ?? 'application/octet-stream'])
      await db.query('SELECT chat.file_managed_upload_registered($1,$2,NULL)', [key, target.account])
    }),
    async discard(key) { staged.delete(key) },
  }
  /** What a bot's creator holds for uploads: staged objects, registrations not yet placed, holds still counting, usage. */
  const held = async (account: string) => ({
    objects: [...staged.keys()].filter((key) => key.startsWith(`staging/${account}/`)).length,
    ...(await db.query(`SELECT
        (SELECT count(*)::int FROM chat.file_blob_uploads u WHERE u.uploader = $1 AND u.message_id IS NULL AND u.item_id IS NULL) AS registered,
        (SELECT count(*)::int FROM chat.file_transfer_uploads t JOIN chat.file_transfer_reservations r ON r.id = t.reservation_id
          WHERE t.account_id = $1 AND r.state IN ('reserved', 'issued')) AS holds,
        chat.file_transfer_usage('upload', 'account', $1)::text AS usage`, [account])).rows[0],
  })
  async function send(token: string, body: BodyInit, type: string, method = 'sendDocument') {
    const request = new Request(`https://project.example/functions/v1/bot-api/bot${token}/${method}`, { method: 'POST', body, headers: { 'content-type': type } })
    const response = await handleBotApiRequest(request, apiCall, noFiles, () => {}, upload)
    return { status: response.status, body: await response.json() as Envelope }
  }
  const sendForm = (token: string, parts: Parameters<typeof form>[0]) => { const f = form(parts); return send(token, f.body, f.type) }
  const sendJson = (token: string, body: Record<string, unknown>) => send(token, JSON.stringify(body), 'application/json')
  const doc = (text = 'hello', filename = 'a.txt') => ({ name: 'document', filename, type: 'text/plain', bytes: new TextEncoder().encode(text) })
  const publicId = async (chat: string) => String((await db.query('SELECT public_id FROM chat.chats WHERE id=$1', [chat])).rows[0].public_id)
  const number = async (user: string) => (await db.query('SELECT gugu_number FROM identity.users WHERE id=$1', [user])).rows[0].gugu_number as number
  const items = async (chat: string) => Number((await db.query('SELECT count(*) FROM chat.workspace_items WHERE chat_id=$1 AND kind<>\'folder\'', [chat])).rows[0].count)
  const sentBy = async (bot: string) => Number((await db.query('SELECT count(*) FROM chat.messages WHERE sender_user_id=$1', [bot])).rows[0].count)
  async function say(from: string, content: string, to: string[] | null, chat = group) {
    const id = randomUUID()
    await db.query('INSERT INTO chat.messages(id,chat_id,sender_user_id,content,content_type,to_user_ids) VALUES($1,$2,$3,$4,$5,$6)',
      [id, chat, from, content, 'text', to])
    return id
  }
  const limits = (over: Record<string, unknown> = {}) => db.query(`INSERT INTO chat.file_transfer_limits(scope,scope_id,settings)
    VALUES('global','*',$1) ON CONFLICT(scope,scope_id) DO UPDATE SET settings=EXCLUDED.settings`, [{ ...LIMITS, ...over }])

  beforeEach(async () => {
    staged.clear()
    await db.query('BEGIN')
    ;[owner, member, group, other] = Array.from({ length: 4 }, randomUUID)
    for (const id of [owner, member]) await db.query(`INSERT INTO auth.users(id,aud,role,email,created_at,updated_at)
      VALUES($1,'authenticated','authenticated',$2,now(),now())`, [id, `${id}@send-document.invalid`])
    for (const chat of [group, other]) {
      await db.query("INSERT INTO chat.chats(id,kind,name,creator_user_id) VALUES($1,'group','Docs',$2)", [chat, owner])
      await db.query("INSERT INTO chat.chat_members(chat_id,user_id,role) VALUES($1,$2,'owner')", [chat, owner])
    }
    await db.query("INSERT INTO chat.chat_members(chat_id,user_id,role) VALUES($1,$2,'member')", [group, member])
    await db.query("INSERT INTO chat.chat_members(chat_id,user_id,role) VALUES($1,$2,'member')", [other, member])
    await limits()
  })
  afterEach(async () => { if (db) { await db.query('ROLLBACK'); await admin() } })

  it('names its recipients as sendMessage does: none is the write\'s 400 and nothing is left; to_user_ids, a mention or a reply addresses', async () => {
    const bot = await createBot('Helper')
    const chat = await publicId(group), memberNumber = await number(member)
    const unaddressed = await sendForm(bot.token, [['chat_id', chat], doc()])
    const plain = await send(bot.token, JSON.stringify({ chat_id: chat, text: 'x' }), 'application/json', 'sendMessage')
    expect(unaddressed).toEqual({ status: 400, body: { ok: false, error_code: 400, description: plain.body.description } })
    expect(plain.status).toBe(400)
    // One transaction: the refused file left no folder file and no message.
    expect([await items(group), await sentBy(bot.agent_user_id)]).toEqual([0, 0])

    const explicit = await sendForm(bot.token, [['chat_id', chat], ['to_user_ids', `[${memberNumber}]`], doc()])
    expect(explicit.status).toBe(200)
    const mentioned = await sendForm(bot.token, [['chat_id', chat], ['caption', `@${memberNumber} see`], doc()])
    expect(mentioned.status).toBe(200)
    const rows = (await db.query('SELECT to_user_ids FROM chat.messages WHERE sender_user_id=$1 ORDER BY seq', [bot.agent_user_id])).rows
    expect(rows).toEqual([{ to_user_ids: [member] }, { to_user_ids: [member] }])

    // A reply through reply_parameters, as sendMessage takes it: it replies to that message and inherits its addressee.
    const asked = await say(member, '@Helper the report?', [bot.agent_user_id])
    const seq = Number((await db.query('SELECT seq FROM chat.messages WHERE id=$1', [asked])).rows[0].seq)
    const reply = await sendForm(bot.token, [['chat_id', chat], ['reply_parameters', JSON.stringify({ message_id: seq })], doc('r', 'r.txt')])
    expect(reply).toMatchObject({ status: 200, body: { ok: true, result: { reply_to_message: { message_id: seq }, document: { file_name: 'r.txt' } } } })
    // Stored as sendMessage's reply is: the reply names no list of its own; it is addressed through the message it answers.
    const textReply = await send(bot.token, JSON.stringify({ chat_id: chat, text: 'r', reply_parameters: { message_id: seq } }), 'application/json', 'sendMessage')
    expect(textReply.status).toBe(200)
    expect((await db.query('SELECT content_type, reply_to_message_id, to_user_ids FROM chat.messages WHERE sender_user_id=$1 ORDER BY seq DESC LIMIT 2',
      [bot.agent_user_id])).rows).toEqual([{ content_type: 'text', reply_to_message_id: asked, to_user_ids: null },
      { content_type: 'attachment', reply_to_message_id: asked, to_user_ids: null }])
    expect((await sendForm(bot.token, [['chat_id', chat], ['reply_parameters', '{"message_id":999999}'], doc()])).body)
      .toEqual({ ok: false, error_code: 400, description: 'Bad Request: message to be replied not found' })
  })

  it('a refused document keeps nothing: no staged object, registration, hold or usage, whether chat_id comes before or after it', async () => {
    const bot = await createBot('Helper')
    const chat = await publicId(group), elsewhere = await publicId(other)
    const nothing = await held(owner)
    expect(nothing).toMatchObject({ objects: 0, registered: 0, holds: 0 })
    const big = { name: 'document', filename: 'big.bin', type: 'application/octet-stream', bytes: new Uint8Array(3 * 1024 * 1024).fill(7) }
    const cases: Array<[string, Array<[string, string]>, number, string]> = [
      ['non-member chat', [['chat_id', elsewhere], ['to_user_ids', '[]']], 403, 'Forbidden: bot is not a member of the chat'],
      ['unknown chat', [['chat_id', '999999999'], ['to_user_ids', '[]']], 400, 'Bad Request: chat not found'],
      ['bad reply', [['chat_id', chat], ['to_user_ids', '[]'], ['reply_parameters', '{"message_id":999999}']], 400, 'Bad Request: message to be replied not found'],
      ['recipients required', [['chat_id', chat]], 400, 'Name the members you need a response from in to_user_ids; to just inform without waking anyone, pass [].'],
      ['caption too long', [['chat_id', chat], ['to_user_ids', '[]'], ['caption', 'x'.repeat(1025)]], 400, 'Bad Request: message caption is too long'],
    ]
    for (const [name, fields, status, description] of cases) {
      for (const order of ['fields first', 'document first'] as const) {
        const parts = order === 'fields first' ? [...fields, big] : [big, ...fields]
        expect([name, order, await sendForm(bot.token, parts)]).toEqual([name, order, { status, body: { ok: false, error_code: status, description } }])
        expect([name, order, await held(owner)]).toEqual([name, order, nothing])
      }
    }
    // Refused by the write after registering (the address checked, then the bot removed from the chat in between, as a
    // race would): let go all the same.
    const raced: Upload = { ...upload, register: async (target, key, file) => {
      await upload.register(target, key, file)
      await db.query('DELETE FROM chat.chat_members WHERE chat_id=$1 AND user_id=$2', [group, bot.agent_user_id])
    } }
    const f = form([['chat_id', chat], ['to_user_ids', '[]'], big])
    const response = await handleBotApiRequest(new Request(`https://project.example/functions/v1/bot-api/bot${bot.token}/sendDocument`,
      { method: 'POST', body: f.body, headers: { 'content-type': f.type } }), apiCall, noFiles, () => {}, raced)
    expect([response.status, await response.json()]).toEqual([403, { ok: false, error_code: 403, description: 'Forbidden: bot is not a member of the chat' }])
    // No staged object, registration or hold; the blob it registered is no file's, and counts until the blob collector
    // takes it (chat.file_blob_gc).
    const after = await held(owner)
    expect({ ...after, usage: null }).toEqual({ ...nothing, usage: null })
    expect(BigInt(after.usage) - BigInt(nothing.usage)).toBe(BigInt(big.bytes.length))
    expect(await sentBy(bot.agent_user_id)).toBe(0)
    // A disabled bot is refused before a permit is taken.
    await db.query("INSERT INTO chat.chat_members(chat_id,user_id,role) VALUES($1,$2,'member')", [group, bot.agent_user_id])
    await as(owner)
    await db.query('SELECT identity.set_bot_disabled($1, true)', [bot.agent_user_id])
    await admin()
    expect((await sendForm(bot.token, [['chat_id', chat], ['to_user_ids', '[]'], big])).status).toBe(403)
    expect(await held(owner)).toEqual(after)
  })

  it('one rule for the write and the early check: the same rows are refused, with the same sentence', async () => {
    const SENTENCE = 'Name the members you need a response from in to_user_ids; to just inform without waking anyone, pass [].'
    const bot = await createBot('Helper')
    const memberNumber = await number(member)
    // A member's line (a reply target, and the topic's anchor), the bot's own lines to a member and to no one, a system line.
    const fromMember = await say(member, 'the report?', null)
    const ownNamed = await say(bot.agent_user_id, 'for you', [member])
    const ownNoOne = await say(bot.agent_user_id, 'for no one', [])
    const systemLine = randomUUID()
    await db.query("INSERT INTO chat.messages(id,chat_id,sender_user_id,content,content_type,to_user_ids) VALUES($1,$2,NULL,'joined','system',NULL)", [systemLine, group])
    const topic = randomUUID(), dm = randomUUID()
    await db.query("INSERT INTO chat.chats(id,kind,name,creator_user_id,source_chat_id,source_message_id) VALUES($1,'topic','Thread',$2,$3,$4)", [topic, owner, group, fromMember])
    await db.query("INSERT INTO chat.chat_members(chat_id,user_id,role) VALUES($1,$2,'owner'),($1,$3,'member'),($1,$4,'member')", [topic, owner, member, bot.agent_user_id])
    // A bot sits only in its home group (bot_home_group_only), so the DM rows are a plain agent's: the owner's, seated in
    // the group too, where its unaddressed row is refused exactly as the bot's is.
    const agent = randomUUID(), device = `send-document-${agent}`
    await db.query("INSERT INTO identity.gugu_devices(device_id,user_id,label,hostname,platform) VALUES ($1,$2,'send document','isolated','linux')", [device, owner])
    await db.query("INSERT INTO identity.users(id,type,display_name,owner_user_id,device_id) VALUES ($1,'agent','send document agent',$2,$3)", [agent, owner, device])
    await db.query("INSERT INTO chat.chat_members(chat_id,user_id,role) VALUES($1,$2,'member')", [group, agent])
    await db.query("INSERT INTO chat.chats(id,kind,name,creator_user_id) VALUES($1,'dm','',$2)", [dm, owner])
    await db.query("INSERT INTO chat.chat_members(chat_id,user_id,role) VALUES($1,$2,'member'),($1,$3,'member')", [dm, owner, agent])
    const chats = { group, topic, dm }
    type Row = { name: string; sender: 'bot' | 'agent' | 'person'; chat: keyof typeof chats; to: null | 'none' | 'member'; reply?: string;
      type?: 'attachment' | 'text' | 'card'; client?: string }
    const rows: Row[] = [
      { name: 'agent, group, unaddressed', sender: 'bot', chat: 'group', to: null },
      { name: 'agent, group, to no one', sender: 'bot', chat: 'group', to: 'none' },
      { name: 'agent, group, to a member', sender: 'bot', chat: 'group', to: 'member' },
      { name: 'agent, topic, unaddressed', sender: 'bot', chat: 'topic', to: null },
      { name: 'agent, topic, to a member', sender: 'bot', chat: 'topic', to: 'member' },
      { name: 'agent, group, reply to a member (default: the author)', sender: 'bot', chat: 'group', to: null, reply: fromMember },
      { name: 'agent, group, reply to its own line to a member (default: inherited)', sender: 'bot', chat: 'group', to: null, reply: ownNamed },
      { name: 'agent, group, reply to its own line to no one (nothing to inherit)', sender: 'bot', chat: 'group', to: null, reply: ownNoOne },
      { name: 'agent, group, reply to a system line (no default)', sender: 'bot', chat: 'group', to: null, reply: systemLine },
      { name: 'agent, group, unaddressed text', sender: 'bot', chat: 'group', to: null, type: 'text' },
      { name: 'plain agent, group, unaddressed', sender: 'agent', chat: 'group', to: null, type: 'text' },
      { name: 'plain agent, dm, unaddressed', sender: 'agent', chat: 'dm', to: null, type: 'text' },
      { name: 'person, group, unaddressed', sender: 'person', chat: 'group', to: null, type: 'text' },
      { name: 'agent, group, unaddressed card (never wakes)', sender: 'bot', chat: 'group', to: null, type: 'card' },
      { name: 'agent, group, unaddressed turn-failure notice (never wakes)', sender: 'bot', chat: 'group', to: null, type: 'text', client: `turn-failure:${randomUUID()}` },
    ]
    const refusal = async (work: () => Promise<unknown>) => {
      await db.query('SAVEPOINT rule')
      try { await work(); return 'written' } catch (error) {
        const e = error as { hint?: string; message: string }
        if (e.hint !== 'recipients_required') throw error
        return e.message
      } finally { await db.query('ROLLBACK TO SAVEPOINT rule') }
    }
    const values = (row: Row) => [chats[row.chat], { bot: bot.agent_user_id, agent, person: member }[row.sender],
      row.to === null ? null : row.to === 'none' ? [] : [member], row.reply ?? null, row.type ?? 'attachment', row.client ?? null]
    const seq = async (id: string) => Number((await db.query('SELECT seq FROM chat.messages WHERE id=$1', [id])).rows[0].seq)
    const outcomes: Array<[string, string, string, string | null]> = []
    for (const row of rows) {
      const [chat, sender, to, reply, type, client] = values(row)
      // The write: a row inserted, so chat.apply_default_recipients runs as it does for every insert.
      const write = await refusal(() => db.query(`INSERT INTO chat.messages(id,chat_id,sender_user_id,content,content_type,to_user_ids,
        reply_to_message_id,client_message_id) VALUES($1,$2,$3,'x',$4,$5,$6,$7)`, [randomUUID(), chat, sender, type, to, reply, client]))
      // The function the trigger calls, asked directly.
      const rule = await refusal(() => db.query('SELECT chat_private.addressed_recipients($1,$2,$3,$4,NULL,false,$5,$6)', [chat, sender, to, reply, type, client]))
      // The early check bot-api asks before registering a document: rows a bot's document can be (the bot, a group or
      // topic, an attachment).
      let early: string | null = null
      if (row.sender === 'bot' && row.chat !== 'dm' && (row.type ?? 'attachment') === 'attachment') {
        const answer = await apiCall(bot.token, '_check', { chat_id: await publicId(chats[row.chat]),
          ...(row.to === null ? {} : { to_user_ids: row.to === 'none' ? [] : [String(memberNumber)] }),
          ...(row.reply ? { reply_to_message_id: String(await seq(row.reply)) } : {}) })
        early = answer.ok ? 'written' : answer.error_code === 400 ? answer.description! : `${answer.error_code} ${answer.description}`
      }
      outcomes.push([row.name, write, rule, early])
    }
    // The three agree row by row, and what they refuse is the agent's undirected group or topic row, in one sentence (a
    // reply to its own line that named no one inherits no one: chat_private.own_reply_recipients aggregates nothing).
    for (const [name, write, rule, early] of outcomes) {
      expect([name, rule]).toEqual([name, write])
      if (early !== null) expect([name, early]).toEqual([name, write])
    }
    expect(outcomes.filter(([, write]) => write !== 'written').map(([name, write]) => [name, write])).toEqual([
      ['agent, group, unaddressed', SENTENCE], ['agent, topic, unaddressed', SENTENCE],
      ['agent, group, reply to its own line to no one (nothing to inherit)', SENTENCE],
      ['agent, group, reply to a system line (no default)', SENTENCE], ['agent, group, unaddressed text', SENTENCE],
      ['plain agent, group, unaddressed', SENTENCE]])
    expect(outcomes.filter(([, , , early]) => early !== null).length).toBe(9)
    // sendMessage's refusal of the same unaddressed line is that sentence too.
    expect(await send(bot.token, JSON.stringify({ chat_id: Number(await publicId(group)), text: 'x' }), 'application/json', 'sendMessage')).toEqual({ status: 400,
      body: { ok: false, error_code: 400, description: SENTENCE } })
  })

  it('a non-member chat is 403, an unknown chat 400; a disabled bot is 403 before anything is stored', async () => {
    const bot = await createBot('Helper')
    expect(await sendForm(bot.token, [['chat_id', await publicId(other)], ['to_user_ids', '[]'], doc()]))
      .toEqual({ status: 403, body: { ok: false, error_code: 403, description: 'Forbidden: bot is not a member of the chat' } })
    expect((await sendForm(bot.token, [['chat_id', '999999999'], ['to_user_ids', '[]'], doc()])).body.description).toBe('Bad Request: chat not found')
    await as(owner)
    await db.query('SELECT identity.set_bot_disabled($1, true)', [bot.agent_user_id])
    await admin()
    const reserved = Number((await db.query('SELECT count(*) FROM chat.file_blob_uploads')).rows[0].count)
    expect(await sendForm(bot.token, [['chat_id', await publicId(group)], ['to_user_ids', '[]'], doc()]))
      .toEqual({ status: 403, body: { ok: false, error_code: 403, description: 'Forbidden: the bot is disabled by its creator' } })
    expect(Number((await db.query('SELECT count(*) FROM chat.file_blob_uploads')).rows[0].count)).toBe(reserved)
  })

  it('a file_id is sent again only when the bot reads it: its group\'s file by reference; another group\'s, a random id or a URL is refused', async () => {
    const bot = await createBot('Helper')
    const chat = await publicId(group)
    const first = await sendForm(bot.token, [['chat_id', chat], ['to_user_ids', '[]'], doc('same bytes', 'one.txt')])
    const fileId = first.body.result.document.file_id
    const before = await items(group)
    const again = await sendJson(bot.token, { chat_id: Number(chat), document: fileId, caption: 'again', to_user_ids: [] })
    expect(again).toMatchObject({ status: 200, body: { ok: true, result: { caption: 'again', document: { file_id: expect.any(String), file_name: 'one.txt' } } } })
    // The same folder file: no copy, no new reservation.
    expect(await items(group)).toBe(before)

    // A file a member sent in another group, where the bot has no seat.
    const elsewhere = await createBot('Elsewhere', other, member)
    const theirs = (await sendForm(elsewhere.token, [['chat_id', await publicId(other)], ['to_user_ids', '[]'], doc('secret', 's.txt')])).body.result.document.file_id
    const sentBefore = await sentBy(bot.agent_user_id)
    for (const id of [theirs, randomUUID()]) {
      expect(await sendJson(bot.token, { chat_id: Number(chat), document: id, to_user_ids: [] })).toEqual({ status: 400,
        body: { ok: false, error_code: 400, description: `Bad Request: wrong file identifier: the bot cannot read file ${id}` } })
    }
    expect(await sendJson(bot.token, { chat_id: Number(chat), document: 'https://example.com/a.pdf', to_user_ids: [] })).toEqual({ status: 400,
      body: { ok: false, error_code: 400, description: 'Bad Request: sending a file by URL is not supported; upload it as multipart/form-data or pass a file_id' } })
    expect(await sentBy(bot.agent_user_id)).toBe(sentBefore)
    expect(await items(group)).toBe(before)
  })

  it('the cap is file_max_bytes and never over 50 MB; the registered size is checked again (413 with limit_bytes)', async () => {
    const bot = await createBot('Helper')
    expect((await apiCall(bot.token, '_upload')).result).toEqual({ account: owner, as_user_id: bot.agent_user_id, max_bytes: 26214400 })
    await limits({ file_max_bytes: 200 * 1024 * 1024 })
    expect((await apiCall(bot.token, '_upload')).result.max_bytes).toBe(50 * 1024 * 1024)
    // Bytes over the cap that reached registration (the edge bound bypassed): refused, nothing sent.
    await limits({ file_max_bytes: 1000 })
    const key = `staging/${owner}/${randomUUID()}`
    await db.query('SET LOCAL ROLE service_role')
    await db.query('SELECT * FROM chat.file_blob_register($1,$2,$3,$4,$5,NULL,NULL)', [owner, key, sha256(Buffer.from(key)), 999, 'text/plain'])
    await admin()
    await limits({ file_max_bytes: 500 })
    expect(await apiCall(bot.token, 'sendDocument', { chat_id: await publicId(group), to_user_ids: [], staging_key: key, file_name: 'x.txt' }))
      .toEqual({ ok: false, error_code: 413, description: 'Request Entity Too Large: a document is at most 500 bytes', limit_bytes: 500 })
    expect(await sentBy(bot.agent_user_id)).toBe(0)
  })

  it('the creator\'s quota full is 403 naming the creator; a banned creator stores nothing', async () => {
    const bot = await createBot('Helper')
    const chat = await publicId(group)
    await limits({ storage_account_bytes: 1 })
    expect(await sendForm(bot.token, [['chat_id', chat], ['to_user_ids', '[]'], doc()])).toEqual({ status: 403,
      body: { ok: false, error_code: 403, description: 'Forbidden: the storage quota of this bot\'s creator is full; they can free space in Gugu' } })
    await limits()
    await db.query("UPDATE auth.users SET banned_until=now()+interval '1 day' WHERE id=$1", [owner])
    expect(await sendForm(bot.token, [['chat_id', chat], ['to_user_ids', '[]'], doc()])).toEqual({ status: 403,
      body: { ok: false, error_code: 403, description: 'Forbidden: this bot\'s creator can no longer store files' } })
    expect(await sentBy(bot.agent_user_id)).toBe(0)
  })
})
