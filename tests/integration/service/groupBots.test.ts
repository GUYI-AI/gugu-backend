import { createHash, createHmac, randomUUID } from 'node:crypto'
import { Client } from 'pg'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import type { FileReadDeps, Rpc } from '../../../supabase/functions/_shared/attachments-core'
import { handleFileDownload } from '../../../supabase/functions/_shared/file-transfer-core'
import { type BotFiles, botFileRpc } from '../../../supabase/functions/bot-api/files'
import { handleBotApiRequest } from '../../../supabase/functions/bot-api/handler'

// 20261218130000_group_bots: bots created in a group, their tokens, and chat.bot_api_call (the Bot API behind the
// bot-api edge function), with 20261218150000_bot_api_file_download (a bot's file read as a download; deleteWebhook) and
// 20261220190000_bots_as_agents (a bot is an ordinary agent: seated, woken, sending and reading as one), with
// 20261220220000_bot_api_devdb_fixes (what a run on a shared deployment found: a bot reads a file as a member does, through
// the attachments function's own read, bot-api/files.ts). Each case is one transaction, rolled back, so now() is one
// instant within it; the file service is not part of it (tests/integration/files/botDocumentNow.test.ts reads a text
// document's unstored edits), so a document's text here is its row's, as an installation without one reads it.
let db: Client
let owner: string, member: string, group: string, other: string
type Envelope = { ok: boolean; result?: any; error_code?: number; description?: string; parameters?: { retry_after: number } }

async function admin() { await db.query('RESET ROLE') }
async function as(user: string) {
  await db.query('SET LOCAL ROLE authenticated')
  await db.query("SELECT set_config('request.jwt.claims',$1,true)", [JSON.stringify({ sub: user, role: 'authenticated' })])
}
async function createBot(name = 'Helper', chat = group, by = owner, origin?: string) {
  await as(by)
  const row = (await (origin === undefined
    ? db.query('SELECT * FROM identity.create_group_bot($1,$2)', [chat, name])
    : db.query('SELECT * FROM identity.create_group_bot($1,$2,$3)', [chat, name, origin]))).rows[0]
  await admin()
  return row as { agent_user_id: string; gugu_number: number; token: string }
}
async function api(token: string, method: string, args: Record<string, unknown> = {}): Promise<Envelope> {
  return (await db.query('SELECT chat.bot_api_call($1,$2,$3) AS r', [token, method, args])).rows[0].r
}
// A call as `user` that must be refused; the refusal is returned and the transaction goes on.
async function refusedAs(user: string, sql: string, params: unknown[]) {
  await as(user)
  await db.query('SAVEPOINT refused')
  const error = await db.query(sql, params).then(() => null, (e) => e)
  await db.query('ROLLBACK TO SAVEPOINT refused'); await admin()
  expect(error).not.toBeNull()
  return error
}
const groupBots = async (by: string, chat = group) => {
  await as(by)
  const { rows } = await db.query('SELECT * FROM chat.group_bots($1)', [chat])
  await admin()
  return rows
}
// The bot-api HTTP layer over this database: the edge handler, with chat.bot_api_call as its call, and a file read as
// download.ts makes it (the member's read, its calls '_file_call' as the bot) over this database and `store`.
async function http(token: string, method: string, body: Record<string, unknown>) {
  const request = new Request(`https://project.example/functions/v1/bot-api/bot${token}/${method}`,
    { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
  const response = await handleBotApiRequest(request, (t, m, args) => api(t, m, args), botFiles())
  return { status: response.status, body: await response.json() as Envelope }
}
// The write's refusal of an agent's non-reply message that names no one (20261220120000), as the agent reads it.
async function recipientsRequired(agent: string) {
  await db.query('SAVEPOINT agent_write')
  const refused = await say(agent, 'status').then(() => null, (error) => error)
  await db.query('ROLLBACK TO SAVEPOINT agent_write')
  expect(refused).toMatchObject({ code: '22023', hint: 'recipients_required' })
  return refused.message as string
}
async function say(from: string, content: string, to: string[] | null = null, chat = group) {
  const id = randomUUID()
  await db.query('INSERT INTO chat.messages(id,chat_id,sender_user_id,content,content_type,to_user_ids) VALUES($1,$2,$3,$4,$5,$6)',
    [id, chat, from, content, 'text', to])
  return id
}
const number = async (user: string) => String((await db.query('SELECT gugu_number FROM identity.users WHERE id=$1', [user])).rows[0].gugu_number)
const publicId = async (chat: string) => String((await db.query('SELECT public_id FROM chat.chats WHERE id=$1', [chat])).rows[0].public_id)
const wakes = async (message: string) =>
  (await db.query('SELECT agent_user_id FROM chat.message_agent_wakes WHERE message_id=$1 ORDER BY agent_user_id', [message])).rows.map(r => r.agent_user_id)
const contents = (page: Envelope) => page.result.map((u: any) => u.content)
async function removeAndAddBack(bot: string, ...listenMode: string[]) {
  await as(owner)
  await db.query('SELECT chat.remove_group_member_as($1,$2,$3)', [group, bot, owner])
  const add = listenMode.length ? 'SELECT chat.add_group_agent($1,$2,NULL,$3,false,$4) AS r' : 'SELECT chat.add_group_agent($1,$2,NULL,$3) AS r'
  expect((await db.query(add, [group, bot, owner, ...listenMode])).rows[0].r).toMatchObject({ status: 'joined' })
  await admin()
}
// A file message as the client sends one: register the uploaded blob (service), then commit it as the sender.
async function sendFile(from: string, name: string, to: string[] = [], size = 5,
  { type = 'text/plain', sha = '', whisper = false }: { type?: string; sha?: string; whisper?: boolean } = {}) {
  const key = `staging/${from}/${randomUUID()}`, id = randomUUID()
  await db.query('SET LOCAL ROLE service_role')
  await db.query('SELECT * FROM chat.file_blob_register($1,$2,$3,$4,$5,$6,$7)',
    [from, key, sha || createHash('sha256').update(id).digest('hex'), size, type, null, null])
  await as(from)
  await db.query('SELECT * FROM chat.attachment_commit($1,$2,$3,$4,$5,$6,NULL,NULL,false,$7,NULL,NULL)', [key, id, group, from, name, to, whisper])
  await admin()
  return id
}
// A text file as the attachments function sends one: an upload the classifier read as text (workspaceTextKind) is
// registered with its text, and the commit makes it a live document (20261203000000).
async function sendDocument(from: string, name: string, text: string, type: string, to: string[] = []) {
  const bytes = Buffer.from(text)
  await downloadLimits()
  await as(from)
  const permit = (await db.query('SELECT chat.file_managed_upload_as($1,$2,$3,$4,$5) AS r', [randomUUID(), group, from, bytes.length, type])).rows[0].r
  await db.query('SET LOCAL ROLE service_role')
  await db.query('SELECT * FROM chat.file_blob_register($1,$2,$3,$4,$5)', [from, permit.staging_key, createHash('sha256').update(bytes).digest('hex'), bytes.length, type])
  await db.query('SELECT chat.file_managed_upload_registered($1,$2,$3)', [permit.staging_key, from, { text, content_type: type }])
  const id = randomUUID()
  await as(from)
  await db.query('SELECT * FROM chat.attachment_commit($1,$2,$3,$4,$5,$6)', [permit.staging_key, id, group, from, name, to])
  await admin()
  expect((await db.query('SELECT w.kind FROM chat.messages m JOIN chat.workspace_items w ON w.id=m.file_item_id WHERE m.id=$1', [id])).rows)
    .toEqual([{ kind: 'document' }])
  return id
}
// A PostgREST call within this transaction: `fn` with named arguments, as `user` (null: the service role), its error in
// PostgREST's shape. A refused call is rolled back to before it, and the transaction goes on.
const rpc = (user: string | null): Rpc => async (fn, args) => {
  const names = Object.keys(args)
  if (user) await as(user)
  else {
    await db.query('SET LOCAL ROLE service_role')
    await db.query("SELECT set_config('request.jwt.claims',$1,true)", [JSON.stringify({ role: 'service_role' })])
  }
  await db.query('SAVEPOINT rpc')
  try {
    const { rows } = await db.query(`SELECT ${fn === 'workspace_get_as' ? 'to_jsonb(r)' : 'r'} AS v FROM chat.${fn}(${
      names.map((name, i) => `${name}=>$${i + 1}`).join(',')}) r`, names.map((name) => args[name]))
    await db.query('RELEASE SAVEPOINT rpc'); await admin()
    return { data: fn === 'workspace_get_as' ? rows.map((row) => row.v) : rows[0]?.v, error: null }
  } catch (error: any) {
    await db.query('ROLLBACK TO SAVEPOINT rpc'); await admin()
    return { data: null, error: { message: error.message, code: error.code, hint: error.hint, details: error.detail } }
  }
}
const legacyDocumentLink = async () => ({ url: 'https://edge.test/document-text', expiresAt: '2026-12-20T00:00:00Z' })
// The stores as a signed link answers them: `store` maps bucket/object to bytes (bucket 'oss' is the attachments store).
const stores = (store: Map<string, Uint8Array>): Pick<FileReadDeps, 'storageSignedUrl' | 'objects' | 'fetch'> => ({
  storageSignedUrl: async (bucket, object) => `store:${bucket}/${object}`,
  objects: { sign: async (object: string) => ({ url: `store:oss/${object}`, expiresAt: '2026-12-20T00:00:00Z' }) } as never,
  fetch: async (url) => {
    const bytes = store.get(url.slice('store:'.length))
    return bytes ? new Response(bytes) : new Response(null, { status: 404 })
  },
})
// A member's download, as the attachments function answers file-download (no document service: the folder row's text).
async function memberDownload(user: string, message: string) {
  const deps: FileReadDeps = { userRpc: rpc(user), serviceRpc: rpc(null), ...stores(new Map()), legacyDocumentLink }
  return await handleFileDownload(deps, user, { ref: { message_id: message }, request_id: randomUUID() }) as Record<string, any>
}
// A bot's read as bot-api/download.ts makes it: the member's read, its calls chat.bot_api_call '_file_call' as the bot.
const botFiles = (store: Map<string, Uint8Array> = new Map()): BotFiles => async (token) =>
  ({ userRpc: botFileRpc(rpc(null), token), serviceRpc: rpc(null), ...stores(store), legacyDocumentLink })
// A bot's download over HTTP (…/file/bot<token>/<file_path>); stored bytes come from `store`.
async function botDownload(token: string, path: string, store: Map<string, Uint8Array> = new Map()) {
  const response = await handleBotApiRequest(new Request(`https://project.example/functions/v1/bot-api/file/bot${token}/${path}`),
    (t, m, args) => api(t, m, args), botFiles(store))
  return { status: response.status, type: response.headers.get('content-type'), bytes: new Uint8Array(await response.arrayBuffer()) }
}
const refusal = (download: { bytes: Uint8Array }) => JSON.parse(new TextDecoder().decode(download.bytes)) as Envelope
const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex')
// An installation's download limits, as every download needs (chat.file_transfer_settings); this transaction only.
const downloadLimits = (over: Record<string, number> = {}) => db.query(`INSERT INTO chat.file_transfer_limits(scope,scope_id,settings)
  VALUES('global','*',$1) ON CONFLICT(scope,scope_id) DO UPDATE SET settings=EXCLUDED.settings`, [{ inventory_ready: true,
  storage_global_bytes: 1e12, storage_account_bytes: 1e12, storage_group_bytes: 1e12,
  download_global_bytes: 1e12, download_account_bytes: 1e12, download_group_bytes: 1e12,
  upload_permit_seconds: 120, upload_edge_seconds: 400, upload_sign_seconds: 900, upload_inflight_seconds: 600,
  sign_window_seconds: 60, sign_account_count: 100, sign_group_count: 100, download_log_window_seconds: 3600,
  download_log_since: '2000-01-01T00:00:00Z', file_max_bytes: 26214400, ...over }])
// A getUpdates that waits, as bot-api calls the database for one: `name` stands for the wait's own id.
const wait = (token: string, name: string, args: Record<string, unknown> = {}) => api(token, 'getUpdates',
  { ...args, wait: `00000000-0000-4000-8000-00000000000${name}`, ...(args.again ? {} : { seconds: 50 }) })
const signals = async (bot: string) => (await db.query(
  "SELECT event,private,payload FROM realtime.messages WHERE topic='gugu:bot-updates' AND payload->>'bot'=$1 ORDER BY inserted_at", [bot])).rows
const rewindPoll = (bot: string) => db.query("UPDATE chat.bot_polls SET short_polled_at=now()-interval '31 seconds' WHERE agent_user_id=$1", [bot])

beforeAll(async () => {
  const url = new URL(process.env.GUGU_INTEGRATION_DATABASE_URL ?? '')
  if (!['postgres:', 'postgresql:'].includes(url.protocol) || !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)) {
    throw new Error('Group bots require the disposable loopback database')
  }
  db = new Client({ connectionString: url.href }); await db.connect()
})
afterAll(async () => { await db?.end() })
beforeEach(async () => {
  await db.query('BEGIN')
  ;[owner, member, group, other] = Array.from({ length: 4 }, randomUUID)
  for (const id of [owner, member]) await db.query(`INSERT INTO auth.users(id,aud,role,email,created_at,updated_at)
    VALUES($1,'authenticated','authenticated',$2,now(),now())`, [id, `${id}@group-bots.invalid`])
  for (const chat of [group, other]) {
    await db.query("INSERT INTO chat.chats(id,kind,name,creator_user_id) VALUES($1,'group','Bots',$2)", [chat, owner])
    await db.query("INSERT INTO chat.chat_members(chat_id,user_id,role) VALUES($1,$2,'owner')", [chat, owner])
  }
  await db.query("INSERT INTO chat.chat_members(chat_id,user_id,role) VALUES($1,$2,'member')", [group, member])
})
afterEach(async () => { if (db) { await db.query('ROLLBACK'); await admin() } })

describe('creating a bot: seated as any agent', () => {
  it('a member creates a passive, device-less bot with a number; the token is <number>:<secret>, stored only hashed', async () => {
    const bot = await createBot('Helper', group, member)
    expect(bot.token).toMatch(new RegExp(`^${bot.gugu_number}:[A-Za-z0-9_-]{36}$`))
    expect((await db.query('SELECT type,owner_user_id,device_id,agent_public FROM identity.users WHERE id=$1', [bot.agent_user_id])).rows)
      .toEqual([{ type: 'agent', owner_user_id: member, device_id: null, agent_public: false }])
    expect((await db.query('SELECT chat_id,role,listen_mode FROM chat.active_members WHERE user_id=$1', [bot.agent_user_id])).rows)
      .toEqual([{ chat_id: group, role: 'member', listen_mode: 'passive' }])
    const keys = (await db.query('SELECT chat_id,token_hash FROM identity.bot_tokens WHERE agent_user_id=$1', [bot.agent_user_id])).rows
    expect(keys).toHaveLength(1)
    expect(keys[0].chat_id).toBe(group)
    expect(keys[0].token_hash).not.toContain(bot.token.split(':')[1])
  })

  it('the bot gets what every added agent gets: its group_agent_states row and the "joined" line', async () => {
    const bot = await createBot('Helper')
    expect((await db.query('SELECT functional_role FROM chat.group_agent_states WHERE chat_id=$1 AND agent_user_id=$2', [group, bot.agent_user_id])).rows)
      .toEqual([{ functional_role: 'member' }])
    expect((await db.query("SELECT content FROM chat.messages WHERE chat_id=$1 AND content_type='system' AND client_message_id LIKE '%:' || $2",
      [group, bot.agent_user_id])).rows).toEqual([{ content: 'Helper 加入了群聊' }])
  })

  it('in a group whose managers approve agents, the bot waits in the approval queue and reads nothing until seated', async () => {
    await db.query('UPDATE chat.chats SET agent_join_approval=true WHERE id=$1', [group])
    const bot = await createBot('Queued', group, member)
    expect((await db.query('SELECT count(*)::int AS n FROM chat.active_members WHERE user_id=$1', [bot.agent_user_id])).rows[0].n).toBe(0)
    expect((await db.query('SELECT status FROM chat.group_join_requests WHERE chat_id=$1 AND requester_user_id=$2', [group, bot.agent_user_id])).rows)
      .toEqual([{ status: 'pending' }])
    expect(await api(bot.token, 'getUpdates')).toEqual({ ok: true, result: [] })
  })

  it('its owner adds it to another group as any agent of theirs, that group\'s approval queue included', async () => {
    const bot = await createBot()
    await as(owner)
    expect((await db.query('SELECT chat.add_group_agent($1,$2,NULL,$3) AS r', [other, bot.agent_user_id, owner])).rows[0].r)
      .toMatchObject({ status: 'joined' })
    await admin()
    expect((await db.query('SELECT listen_mode FROM chat.active_members WHERE chat_id=$1 AND user_id=$2', [other, bot.agent_user_id])).rows)
      .toEqual([{ listen_mode: 'passive' }])
    // A member's own bot, into a group whose managers approve agents: queued, as any agent of theirs.
    const theirs = await createBot('Theirs', group, member)
    await db.query("INSERT INTO chat.chat_members(chat_id,user_id,role) VALUES($1,$2,'member')", [other, member])
    await db.query('UPDATE chat.chats SET agent_join_approval=true WHERE id=$1', [other])
    await as(member)
    expect((await db.query('SELECT chat.add_group_agent($1,$2,NULL,$3) AS r', [other, theirs.agent_user_id, member])).rows[0].r)
      .toMatchObject({ status: 'pending_approval' })
    await admin()
    expect((await groupBots(owner, other)).find((row) => row.agent_user_id === theirs.agent_user_id)).toMatchObject({ seated: false, pending: true })
  })

  it('nobody but its owner adds it anywhere', async () => {
    const bot = await createBot('Helper', group, member)
    // The group's owner shares the bot's group and manages the other one.
    expect(await refusedAs(owner, 'SELECT chat.add_group_agent($1,$2,NULL,$3)', [other, bot.agent_user_id, owner]))
      .toMatchObject({ message: 'agent_not_owned' })
    expect(await refusedAs(owner, "SELECT chat.request_group_invitation_as($1,$2,'join',$3)", [other, bot.agent_user_id, owner]))
      .toMatchObject({ message: 'invitee_not_visible' })
  })

  it('identity.create_bot makes a bot in no group, which its owner then adds', async () => {
    await as(owner)
    const bot = (await db.query("SELECT * FROM identity.create_bot('Loose', ' Muse ')")).rows[0]
    expect(bot.token.startsWith(`${bot.gugu_number}:`)).toBe(true)
    expect((await db.query('SELECT * FROM identity.my_bots_v2()')).rows)
      .toEqual([expect.objectContaining({ agent_user_id: bot.agent_user_id, display_name: 'Loose', origin: 'Muse', groups: [] })])
    // A released client reads my_bots and needs a group in every row: a bot in none is not in it.
    expect((await db.query('SELECT * FROM identity.my_bots()')).rows).toEqual([])
    await admin()
    expect((await api(bot.token, 'getMe')).ok).toBe(true)
    await rewindPoll(bot.agent_user_id)
    expect(await api(bot.token, 'getUpdates')).toEqual({ ok: true, result: [] })
    await as(owner)
    await db.query('SELECT chat.add_group_agent($1,$2,NULL,$3)', [other, bot.agent_user_id, owner])
    expect((await db.query('SELECT * FROM identity.my_bots()')).rows)
      .toEqual([expect.objectContaining({ agent_user_id: bot.agent_user_id, home_chat_id: other, seated: true })])
    expect((await db.query('SELECT * FROM identity.my_bots_v2()')).rows[0].groups)
      .toEqual([{ chat_id: other, listen_mode: 'passive', pending: false }])
    await admin()
  })

  it('in two groups: it reads and answers both, is listed in both, and removal from one leaves the other', async () => {
    const bot = await createBot()
    await as(owner)
    await db.query('SELECT chat.add_group_agent($1,$2,NULL,$3)', [other, bot.agent_user_id, owner])
    await admin()
    await say(member, '@Helper here', [bot.agent_user_id])
    await say(owner, '@Helper there', [bot.agent_user_id], other)
    const page = await api(bot.token, 'getUpdates')
    expect(page.result.map((u: any) => [u.content, String(u.chat.id)]))
      .toEqual([['@Helper here', await publicId(group)], ['@Helper there', await publicId(other)]])
    expect((await api(bot.token, 'sendMessage', { chat_id: await publicId(other), text: 'back', to_user_ids: [] })).ok).toBe(true)
    expect((await api(bot.token, 'getMe')).result.can_read_all_group_messages).toBe(false)
    await as(owner)
    await db.query("SELECT chat.set_agent_listen_mode_as($1,$2,'active',$3)", [other, bot.agent_user_id, owner])
    await admin()
    expect((await api(bot.token, 'getMe')).result.can_read_all_group_messages).toBe(true)
    expect((await groupBots(owner, other))[0]).toMatchObject({ agent_user_id: bot.agent_user_id, seated: true, listen_mode: 'active' })
    expect((await groupBots(owner))[0]).toMatchObject({ seated: true, listen_mode: 'passive' })

    await as(owner)
    await db.query('SELECT chat.remove_group_member_as($1,$2,$3)', [group, bot.agent_user_id, owner])
    await admin()
    // The group it was created in lists it to its creator alone, unseated: a released client adds it back from there.
    expect((await groupBots(owner))[0]).toMatchObject({ seated: false, pending: false })
    expect(await groupBots(member)).toEqual([])
    // The creator is in that group, so released clients are still sent there.
    await as(owner)
    expect((await db.query('SELECT home_chat_id, seated FROM identity.my_bots()')).rows).toEqual([{ home_chat_id: group, seated: false }])
    await admin()
    await say(member, '@Helper gone', [bot.agent_user_id])
    await say(owner, '@Helper still', [bot.agent_user_id], other)
    await rewindPoll(bot.agent_user_id)
    const next = await api(bot.token, 'getUpdates', { offset: String(Number(page.result[1].update_id) + 1) })
    expect(contents(next)).toEqual(['@Helper still'])
  })

  it('released clients are sent only to a group its creator is still in', async () => {
    // A bot the member created in the group, added to no other.
    const bot = await createBot('Helper', group, member)
    // Removing the creator takes their bot out with them.
    await as(owner)
    await db.query('SELECT chat.remove_group_member_as($1,$2,$3)', [group, member, owner])
    await as(member)
    expect((await db.query('SELECT * FROM identity.my_bots()')).rows).toEqual([])
    await admin()
  })

  it('identity.create_bot counts against the account’s agent cap', async () => {
    await db.query(`CREATE OR REPLACE FUNCTION hooks.resource_policy(p_account text) RETURNS jsonb
      LANGUAGE sql STABLE SET search_path='' AS $$ SELECT '{"limits":{"agent_total":0}}'::jsonb $$`)
    expect(await refusedAs(owner, "SELECT * FROM identity.create_bot('One more')", [])).toMatchObject({ message: expect.stringContaining('智能体已到上限') })
  })

  it('deleting the group it was created in does not take the bot with it', async () => {
    const bot = await createBot()
    await db.query('DELETE FROM chat.chats WHERE id=$1', [group])
    expect((await db.query('SELECT chat_id FROM identity.bot_tokens WHERE agent_user_id=$1', [bot.agent_user_id])).rows)
      .toEqual([{ chat_id: null }])
    expect((await api(bot.token, 'getMe')).ok).toBe(true)
  })

  async function limitBots() {
    await db.query(`CREATE OR REPLACE FUNCTION hooks.resource_policy(p_account text) RETURNS jsonb
      LANGUAGE sql STABLE SET search_path='' AS $$ SELECT '{"limits":{"group_bots":3}}'::jsonb $$`)
  }

  it('a group enforces its configured bot capacity', async () => {
    await limitBots()
    for (let i = 0; i < 3; i++) await createBot(`Bot ${i}`)
    await db.query('SAVEPOINT extra_bot')
    await expect(createBot('One more')).rejects.toMatchObject({ message: expect.stringContaining('群机器人已到上限（3/3）'), hint: 'limit_group_bots' })
    await db.query('ROLLBACK TO SAVEPOINT extra_bot'); await admin()
  })

  it('a bot removed and added back with no listen mode is seated passive; a listen mode given wins; an ordinary agent stays active', async () => {
    const bot = await createBot()
    const mode = async (user: string) =>
      (await db.query('SELECT listen_mode FROM chat.active_members WHERE chat_id=$1 AND user_id=$2', [group, user])).rows
    await removeAndAddBack(bot.agent_user_id)
    expect(await mode(bot.agent_user_id)).toEqual([{ listen_mode: 'passive' }])
    await removeAndAddBack(bot.agent_user_id, 'active')
    expect(await mode(bot.agent_user_id)).toEqual([{ listen_mode: 'active' }])
    await removeAndAddBack(bot.agent_user_id, 'passive')
    expect(await mode(bot.agent_user_id)).toEqual([{ listen_mode: 'passive' }])
    // An ordinary agent added with no listen mode keeps the default it had: active.
    const agent = randomUUID()
    await db.query("INSERT INTO identity.users(id,type,display_name,owner_user_id) VALUES($1,'agent','Ordinary',$2)", [agent, owner])
    await as(owner)
    expect((await db.query('SELECT chat.add_group_agent($1,$2,NULL,$3) AS r', [group, agent, owner])).rows[0].r).toMatchObject({ status: 'joined' })
    await admin()
    expect(await mode(agent)).toEqual([{ listen_mode: 'active' }])
  })

  it('a removed bot is added back only within the configured limit', async () => {
    await limitBots()
    const bot = await createBot('Back')
    await as(owner)
    await db.query('SELECT chat.remove_group_member_as($1,$2,$3)', [group, bot.agent_user_id, owner])
    await admin()
    for (let i = 0; i < 3; i++) await createBot(`Bot ${i}`)
    await as(owner)
    await db.query('SAVEPOINT at_limit')
    await expect(db.query('SELECT chat.add_group_agent($1,$2,NULL,$3)', [group, bot.agent_user_id, owner]))
      .rejects.toMatchObject({ message: expect.stringContaining('群机器人已到上限（3/3）'), hint: 'limit_group_bots' })
    await db.query('ROLLBACK TO SAVEPOINT at_limit'); await admin()
  })

  it('regenerating the token stops the old one at once', async () => {
    const bot = await createBot()
    await as(owner)
    const fresh = (await db.query('SELECT identity.rotate_bot_token($1) AS t', [bot.agent_user_id])).rows[0].t as string
    await admin()
    expect(await api(bot.token, 'getMe')).toEqual({ ok: false, error_code: 401, description: 'Unauthorized' })
    expect((await api(fresh, 'getMe')).ok).toBe(true)
  })

  it('bot tokens are not readable by clients; the Bot API entry point is service_role only', async () => {
    const { rows } = await db.query(`SELECT has_table_privilege('anon','identity.bot_tokens','SELECT')
        OR has_table_privilege('authenticated','identity.bot_tokens','SELECT')
        OR has_function_privilege('authenticated','identity.is_bot(text)','EXECUTE') AS anon,
      has_function_privilege('authenticated','chat.bot_api_call(text,text,jsonb)','EXECUTE') AS authed,
      has_function_privilege('service_role','chat.bot_api_call(text,text,jsonb)','EXECUTE') AS service`)
    expect(rows[0]).toEqual({ anon: false, authed: false, service: true })
  })

  it('a bot gets no private chat: its owner cannot open one', async () => {
    const bot = await createBot()
    await as(owner)
    await db.query('SAVEPOINT dm')
    await expect(db.query('SELECT chat.open_dm($1)', [bot.agent_user_id])).rejects.toMatchObject({ hint: 'bot_home_group_only' })
    await db.query('ROLLBACK TO SAVEPOINT dm'); await admin()
  })
})

describe('managing a bot: its creator, the group\'s managers, its members', () => {
  it('every member reads the group\'s bots with creator, seat, listen mode, origin, switch and last poll; a non-member is refused', async () => {
    const bot = await createBot('Helper', group, member, ' Muse ')
    expect(await groupBots(owner)).toEqual([expect.objectContaining({ agent_user_id: bot.agent_user_id, display_name: 'Helper',
      owner_user_id: member, seated: true, listen_mode: 'passive', origin: 'Muse', disabled: false, last_polled_at: null })])
    await api(bot.token, 'getUpdates')
    expect((await groupBots(member))[0].last_polled_at).not.toBeNull()
    expect(await refusedAs(member, 'SELECT * FROM chat.group_bots($1)', [other])).toMatchObject({ code: 'GCR01', hint: 'chat_not_readable' })

    await as(member)
    expect((await db.query('SELECT * FROM identity.my_bots()')).rows)
      .toEqual([expect.objectContaining({ agent_user_id: bot.agent_user_id, home_chat_id: group, seated: true, origin: 'Muse', disabled: false })])
    await as(owner)
    expect((await db.query('SELECT * FROM identity.my_bots()')).rows).toEqual([])
    await admin()
  })

  it('a bot waiting in the approval queue is listed unseated and pending; one removed, unseated and not pending', async () => {
    const removed = await createBot('Removed')
    await as(owner)
    await db.query('SELECT chat.remove_group_member_as($1,$2,$3)', [group, removed.agent_user_id, owner])
    await admin()
    await db.query('UPDATE chat.chats SET agent_join_approval=true WHERE id=$1', [group])
    const waiting = await createBot('Waiting', group, member)
    const listed = await groupBots(owner)
    expect(listed.find((bot) => bot.agent_user_id === waiting.agent_user_id)).toMatchObject({ seated: false, pending: true })
    expect(listed.find((bot) => bot.agent_user_id === removed.agent_user_id)).toMatchObject({ seated: false, pending: false })
  })

  it('where a bot runs is optional, at most 20 characters, and only its creator names it', async () => {
    expect(await refusedAs(owner, 'SELECT * FROM identity.create_group_bot($1,$2,$3)', [group, 'Long', 'x'.repeat(21)]))
      .toMatchObject({ code: '22023', hint: 'origin_too_long' })
    const bot = await createBot()
    expect((await groupBots(owner))[0].origin).toBeNull()
    await as(owner)
    await db.query('SELECT identity.set_bot_origin($1,$2)', [bot.agent_user_id, 'x'.repeat(20)])
    expect((await groupBots(owner))[0].origin).toBe('x'.repeat(20))
    expect(await refusedAs(member, 'SELECT identity.set_bot_origin($1,$2)', [bot.agent_user_id, 'Muse'])).toMatchObject({ code: '42501' })
    await as(owner)
    await db.query('SELECT identity.set_bot_origin($1,$2)', [bot.agent_user_id, ''])
    expect((await groupBots(owner))[0].origin).toBeNull()
  })

  it('switched off by its creator, every Bot API call is 403; switched on, the same token works again', async () => {
    const bot = await createBot()
    await say(member, '@Helper while off', [bot.agent_user_id])
    expect(await refusedAs(member, 'SELECT identity.set_bot_disabled($1,true)', [bot.agent_user_id])).toMatchObject({ code: '42501' })
    await as(owner)
    await db.query('SELECT identity.set_bot_disabled($1,true)', [bot.agent_user_id])
    await admin()
    expect((await groupBots(member))[0].disabled).toBe(true)
    const off = { ok: false, error_code: 403, description: 'Forbidden: the bot is disabled by its creator' }
    for (const [method, args] of [['getMe', {}], ['getUpdates', {}], ['sendMessage', { chat_id: await publicId(group), text: 'hi', to_user_ids: [] }]] as const) {
      expect(await api(bot.token, method, args)).toEqual(off)
    }
    expect((await http(bot.token, 'getUpdates', {})).status).toBe(403)

    await as(owner)
    await db.query('SELECT identity.set_bot_disabled($1,false)', [bot.agent_user_id])
    await admin()
    expect(contents(await api(bot.token, 'getUpdates'))).toEqual(['@Helper while off'])
    expect((await groupBots(member))[0].disabled).toBe(false)
  })

  it('what a bot receives is the managers\' to change: its creator, a plain member, is refused; the group owner changes it', async () => {
    const bot = await createBot('Helper', group, member)
    const set = 'SELECT chat.set_agent_listen_mode_as($1,$2,$3,$4)'
    expect(await refusedAs(member, set, [group, bot.agent_user_id, 'active', member]))
      .toMatchObject({ code: '42501', message: 'group_manager_required' })
    await as(owner)
    await db.query(set, [group, bot.agent_user_id, 'active', owner])
    expect((await groupBots(member))[0].listen_mode).toBe('active')
  })
})

// A group bot keeps its own 收到什么. The "many agents → all passive" rule neither counts a bot toward its
// threshold nor turns one passive, so a bot is never in an adjustment's changed list and an undo never touches it.
describe('the many-agents rule leaves a bot\'s listen mode alone', () => {
  const agents = async (n: number) => {
    for (let i = 0; i < n; i++) {
      const id = randomUUID()
      await db.query("INSERT INTO identity.users(id,type,display_name,owner_user_id) VALUES($1,'agent',$2,$3)", [id, `Agent ${id.slice(0, 4)}`, owner])
      await db.query("INSERT INTO chat.chat_members(chat_id,user_id,role,listen_mode) VALUES($1,$2,'member','active')", [group, id])
    }
  }
  const mode = async (user: string) =>
    (await db.query('SELECT listen_mode FROM chat.active_members WHERE chat_id=$1 AND user_id=$2', [group, user])).rows[0]?.listen_mode
  const adjustments = async () =>
    (await db.query('SELECT changed, agent_count FROM chat.agent_flood_adjustments WHERE chat_id=$1', [group])).rows
  const changedIds = (adjustment: { changed: { user_id: string }[] }) => adjustment.changed.map(entry => entry.user_id)

  it('threshold N with N agents and an active bot is no flood; the N+1st agent floods the agents, not the bot', async () => {
    await db.query('UPDATE chat.chats SET agent_flood_threshold=2 WHERE id=$1', [group])
    const bot = await createBot()
    await db.query("UPDATE chat.chat_members SET listen_mode='active' WHERE chat_id=$1 AND user_id=$2", [group, bot.agent_user_id])
    await agents(2)
    expect((await db.query('SELECT agent_flood_tuned_at FROM chat.chats WHERE id=$1', [group])).rows[0].agent_flood_tuned_at).toBeNull()
    expect(await adjustments()).toEqual([])
    await agents(1)
    const [adjustment] = await adjustments()
    expect(adjustment.agent_count).toBe(3)
    expect(changedIds(adjustment)).toHaveLength(3)
    expect(changedIds(adjustment)).not.toContain(bot.agent_user_id)
    expect(await mode(bot.agent_user_id)).toBe('active')
  })

  it('a bot added to a group already under the rule keeps the mode it is added with', async () => {
    await db.query('UPDATE chat.chats SET agent_flood_threshold=2 WHERE id=$1', [group])
    const bot = await createBot()
    await agents(3)
    expect(await adjustments()).toHaveLength(1)
    await removeAndAddBack(bot.agent_user_id, 'active')
    expect(await mode(bot.agent_user_id)).toBe('active')
    expect(changedIds((await adjustments())[0])).not.toContain(bot.agent_user_id)
  })
})

describe('the Bot API', () => {
  it('getMe answers BotFullInfo; an unknown token is 401 and an unknown method 404', async () => {
    const bot = await createBot('Helper')
    expect(await api(bot.token, 'getMe')).toEqual({ ok: true, result: {
      id: bot.gugu_number, is_bot: true, first_name: 'Helper', can_join_groups: true,
      can_read_all_group_messages: false, supports_inline_queries: false } })
    expect((await api(`${bot.gugu_number}:not-the-secret-not-the-secret-xx`, 'getMe')).error_code).toBe(401)
    expect(await api(bot.token, 'banChatMember')).toEqual({ ok: false, error_code: 404, description: 'Not Found' })
  })

  it('getUpdates hands out what woke the bot, at most every 30 s; the offset confirms only what was handed out', async () => {
    const bot = await createBot()
    const first = await say(member, '@Helper hello', [bot.agent_user_id])
    await say(member, 'not for the bot')
    const page = await api(bot.token, 'getUpdates')
    expect(page.ok).toBe(true)
    expect(contents(page)).toEqual(['@Helper hello'])
    expect(page.result[0]).toMatchObject({ chat: { kind: 'group' }, from: { is_bot: false }, mentions: [{ is_bot: true, name: 'Helper' }] })

    const early = await api(bot.token, 'getUpdates')
    expect(early).toMatchObject({ ok: false, error_code: 429, parameters: { retry_after: 30 } })

    // A message that arrives after the page was handed out is not confirmed by an offset past it.
    await rewindPoll(bot.agent_user_id)
    const second = await say(member, '@Helper again', [bot.agent_user_id])
    const offset = Number(page.result[0].update_id) + 1
    const next = await api(bot.token, 'getUpdates', { offset: String(offset) })
    expect(contents(next)).toEqual(['@Helper again'])
    const read = (await db.query("SELECT message_id FROM chat.message_deliveries WHERE message_id=ANY($1) AND status='read'", [[first, second]])).rows
    expect(read.map(r => r.message_id)).toEqual([first])
  })

  it('an offset sent with a paced call (429) is confirmed all the same, as Telegram confirms it', async () => {
    const bot = await createBot()
    const first = await say(member, '@Helper hello', [bot.agent_user_id])
    const page = await api(bot.token, 'getUpdates')
    expect(await api(bot.token, 'getUpdates', { offset: String(Number(page.result[0].update_id) + 1) })).toMatchObject({ error_code: 429 })
    expect((await db.query('SELECT status FROM chat.message_deliveries WHERE message_id=$1', [first])).rows)
      .toEqual([{ status: 'read' }])
    await rewindPoll(bot.agent_user_id)
    expect(await api(bot.token, 'getUpdates')).toEqual({ ok: true, result: [] })
  })

  it('waiting is not paced and does not pace: a wait may follow a wait or a plain call at once, and a plain call a wait', async () => {
    const bot = await createBot()
    expect(await wait(bot.token, 'a')).toEqual({ ok: true, result: [] })
    expect(await wait(bot.token, 'b')).toEqual({ ok: true, result: [] })
    expect(await api(bot.token, 'getUpdates')).toEqual({ ok: true, result: [] })
    expect(await api(bot.token, 'getUpdates')).toMatchObject({ error_code: 429, parameters: { retry_after: 30 } })
    expect(await wait(bot.token, 'c')).toEqual({ ok: true, result: [] })
    expect(await api(bot.token, 'getUpdates')).toMatchObject({ error_code: 429 })
    expect((await groupBots(member))[0].last_polled_at).not.toBeNull()
  })

  it('a wait hands out what came while it waited, again until an offset confirms it, as any call does', async () => {
    const bot = await createBot()
    await wait(bot.token, 'a')
    const first = await say(member, '@Helper hello', [bot.agent_user_id])
    const page = await wait(bot.token, 'a', { again: true })
    expect(contents(page)).toEqual(['@Helper hello'])
    // The answer never reached the bot: it asks again without the offset.
    expect(contents(await wait(bot.token, 'b'))).toEqual(['@Helper hello'])
    expect(await wait(bot.token, 'c', { offset: String(Number(page.result[0].update_id) + 1) })).toEqual({ ok: true, result: [] })
    expect((await db.query('SELECT status FROM chat.message_deliveries WHERE message_id=$1', [first])).rows).toEqual([{ status: 'read' }])
  })

  it.each([['as #24 has it', false], ['with every agent row hidden from clients', true]])(
    'a signed-in member wakes a waiting bot by an @, a reply and an @ in a topic, whatever agent rows they read: %s', async (_name, hidden) => {
      const bot = await createBot(), memberNumber = await number(member)
      const spoke = await api(bot.token, 'sendMessage', { chat_id: await publicId(group), text: `@${memberNumber} hi`, mention_names: [memberNumber] })
      expect(spoke.ok).toBe(true)
      const [{ id: spokeId }] = (await db.query('SELECT id FROM chat.messages WHERE sender_user_id=$1', [bot.agent_user_id])).rows
      const source = await say(owner, 'start here')
      await as(owner)
      const topic = (await db.query('SELECT chat_id FROM chat.create_topic($1,$2,$3,$4)', [group, source, 'Side', [member]])).rows[0].chat_id
      await admin()
      if (hidden) {
        await db.query("CREATE OR REPLACE FUNCTION identity.agent_visible(p_agent_user_id text) RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO '' AS 'SELECT false'")
        await db.query('GRANT EXECUTE ON FUNCTION identity.agent_visible(text) TO authenticated')
      }
      await as(member)
      expect((await db.query('SELECT id FROM identity.users WHERE id=$1', [bot.agent_user_id])).rows).toHaveLength(hidden ? 0 : 1)
      await admin()
      let offset: string | undefined
      for (const [content, chat, to, reply] of [['@Helper hello', group, [bot.agent_user_id], null], ['and this?', group, null, spokeId],
        ['@Helper look', topic, [bot.agent_user_id], null]] as const) {
        expect(await wait(bot.token, 'a', { offset })).toEqual({ ok: true, result: [] })
        const before = (await signals(bot.agent_user_id)).length
        await as(member)
        await db.query(`INSERT INTO chat.messages(id,chat_id,sender_user_id,content,content_type,to_user_ids,reply_to_message_id)
          VALUES($1,$2,$3,$4,'text',$5,$6)`, [randomUUID(), chat, member, content, to, reply])
        await admin()
        expect(await signals(bot.agent_user_id)).toHaveLength(before + 1)
        const page = await wait(bot.token, 'a', { again: true })
        expect(contents(page)).toEqual([content])
        offset = String(Number(page.result[0].update_id) + 1)
      }
    })

  it('a message whose signal was lost is handed out by the next call', async () => {
    const bot = await createBot()
    await wait(bot.token, 'a')
    await say(member, '@Helper unheard', [bot.agent_user_id])
    // Wait a was never woken and ended empty.
    expect(contents(await wait(bot.token, 'b'))).toEqual(['@Helper unheard'])
  })

  it('of two waits the later stands: the earlier is signalled and refused 409; ending in time signals no one', async () => {
    const bot = await createBot()
    const before = (await signals(bot.agent_user_id)).length
    await wait(bot.token, 'a')
    expect(await signals(bot.agent_user_id)).toHaveLength(before)
    await wait(bot.token, 'b')
    expect(await signals(bot.agent_user_id)).toHaveLength(before + 1)
    await say(member, '@Helper hello', [bot.agent_user_id])
    expect(await wait(bot.token, 'a', { again: true })).toEqual({ ok: false, error_code: 409,
      description: 'Conflict: terminated by other getUpdates request; make sure that only one bot instance is running' })
    expect(contents(await wait(bot.token, 'b', { again: true }))).toEqual(['@Helper hello'])
    // b has answered and its time is over: the next wait takes no one's place.
    const after = (await signals(bot.agent_user_id)).length
    await wait(bot.token, 'c', { offset: '999999999999999' })
    await db.query("UPDATE chat.bot_polls SET wait_until=now()-interval '1 second' WHERE agent_user_id=$1", [bot.agent_user_id])
    await wait(bot.token, 'd')
    expect(await signals(bot.agent_user_id)).toHaveLength(after)
  })

  it('a waiting bot that is switched off, given a new token or removed from the group is handed nothing more', async () => {
    const off = await createBot('Off'), rotated = await createBot('Rotated'), removed = await createBot('Removed')
    for (const bot of [off, rotated, removed]) {
      await wait(bot.token, 'a')
      await say(member, 'secret', [bot.agent_user_id])
    }
    const counts = async () => Promise.all([off, rotated].map(async (bot) => (await signals(bot.agent_user_id)).length))
    const before = [(await signals(off.agent_user_id)).length, (await signals(rotated.agent_user_id)).length]
    await as(owner)
    await db.query('SELECT identity.set_bot_disabled($1,true)', [off.agent_user_id])
    await db.query('SELECT identity.rotate_bot_token($1)', [rotated.agent_user_id])
    await db.query('SELECT chat.remove_group_member_as($1,$2,$3)', [group, removed.agent_user_id, owner])
    await admin()
    // The first two are told to look at once; a removed bot's wait ends empty, as its every call does.
    expect(await counts()).toEqual(before.map((n) => n + 1))
    expect(await wait(off.token, 'a', { again: true })).toMatchObject({ error_code: 403 })
    expect(await wait(rotated.token, 'a', { again: true })).toMatchObject({ error_code: 401 })
    expect(await wait(removed.token, 'a', { again: true })).toEqual({ ok: true, result: [] })
  })

  it('the signal is the bot\'s id and nothing else, sent only for a message that wakes a bot', async () => {
    const bot = await createBot()
    const before = (await signals(bot.agent_user_id)).length
    await say(member, 'not for the bot')
    expect(await signals(bot.agent_user_id)).toHaveLength(before)
    await say(member, '@Helper secret words', [bot.agent_user_id])
    const sent = await signals(bot.agent_user_id)
    expect(sent).toHaveLength(before + 1)
    const { id: _, ...payload } = sent.at(-1).payload
    expect({ ...sent.at(-1), payload }).toEqual({ event: 'updates', private: true, payload: { bot: bot.agent_user_id } })
  })

  it('deleteWebhook answers true; with drop_pending_updates every waiting update is dropped', async () => {
    const bot = await createBot()
    await say(member, '@Helper one', [bot.agent_user_id])
    await say(member, '@Helper two', [bot.agent_user_id])
    await say(member, 'not for the bot')
    expect(await api(bot.token, 'deleteWebhook', { drop_pending_updates: 'false' })).toEqual({ ok: true, result: true, description: 'Webhook is already deleted' })
    expect(await api(bot.token, 'deleteWebhook', {})).toMatchObject({ ok: true, result: true })
    expect(await api(bot.token, 'deleteWebhook', { drop_pending_updates: 'maybe' })).toMatchObject({ ok: false, error_code: 400 })
    expect(await api(bot.token, 'deleteWebhook', { drop_pending_updates: 'true' })).toEqual({ ok: true, result: true, description: 'Webhook is already deleted' })
    expect(await api(bot.token, 'getUpdates')).toEqual({ ok: true, result: [] })
    await rewindPoll(bot.agent_user_id)
    await say(member, '@Helper three', [bot.agent_user_id])
    expect(contents(await api(bot.token, 'getUpdates'))).toEqual(['@Helper three'])
    expect(await api('1:' + 'x'.repeat(36), 'deleteWebhook', {})).toMatchObject({ ok: false, error_code: 401 })
  })

  it('sendMessage posts as the bot through the members\' send, replies by message_id; there is no per-minute cap', async () => {
    const bot = await createBot()
    const asked = await say(member, '@Helper hello', [bot.agent_user_id])
    const chat = await publicId(group)
    const seq = (await db.query('SELECT seq FROM chat.messages WHERE id=$1', [asked])).rows[0].seq
    const sent = await api(bot.token, 'sendMessage', { chat_id: chat, text: 'hi', reply_to_message_id: String(seq) })
    expect(sent).toMatchObject({ ok: true, result: { content: 'hi', from: { is_bot: true, name: 'Helper' },
      reply_to: { message_id: Number(seq), content: '@Helper hello', from: { is_bot: false } } } })
    // chat.send_message_idempotent wrote it: the message id is its client_message_id.
    expect((await db.query('SELECT count(*)::int AS n FROM chat.messages WHERE chat_id=$1 AND sender_user_id=$2 AND client_message_id=id',
      [group, bot.agent_user_id])).rows[0].n).toBe(1)
    expect((await api(bot.token, 'sendMessage', { chat_id: await publicId(other), text: 'x' })).error_code).toBe(403)
    for (let i = 1; i < 25; i++) {
      expect((await api(bot.token, 'sendMessage', { chat_id: chat, text: `n${i}`, reply_to_message_id: String(seq) })).ok).toBe(true)
    }
  })

  // A bot's message is an agent's. One that is not a reply and names no one is refused as an agent's tool
  // call is (20261220120000, HINT recipients_required): a 400 whose description is the server's own text.
  it('a non-reply sendMessage naming no one is a 400 with the write\'s own text; a reply or a mention is sent', async () => {
    const bot = await createBot()
    const chat = await publicId(group)
    expect(await api(bot.token, 'sendMessage', { chat_id: chat, text: 'status' }))
      .toEqual({ ok: false, error_code: 400, description: await recipientsRequired(bot.agent_user_id) })
    expect((await db.query('SELECT count(*)::int AS n FROM chat.messages WHERE sender_user_id=$1', [bot.agent_user_id])).rows[0].n).toBe(0)
    const asked = await say(member, '@Helper status?', [bot.agent_user_id])
    const seq = (await db.query('SELECT seq FROM chat.messages WHERE id=$1', [asked])).rows[0].seq
    expect(await api(bot.token, 'sendMessage', { chat_id: chat, text: 'green', reply_to_message_id: String(seq) }))
      .toMatchObject({ ok: true, result: { content: 'green' } })
    const memberNumber = await number(member)
    expect(await api(bot.token, 'sendMessage', { chat_id: chat, text: `@${memberNumber} green`, mention_names: [memberNumber] }))
      .toMatchObject({ ok: true, result: { content: `@${memberNumber} green` } })
  })

  // A bot without recipients has not written the call right: to_user_ids is the agent's argument.
  it('over HTTP: to_user_ids wins over the mentions, [] wakes no one, a mention or a reply addresses, naming no one or a non-member is a 400', async () => {
    const bot = await createBot(), peer = await createBot('Peer')
    const chat = await publicId(group), memberNumber = await number(member)
    const stored = async (answer: { body: Envelope }) => (await db.query(
      'SELECT id, to_user_ids FROM chat.messages WHERE chat_id=$1 AND seq=$2', [group, answer.body.result.message_id])).rows[0]

    expect(await http(bot.token, 'sendMessage', { chat_id: chat, text: 'status' }))
      .toEqual({ status: 400, body: { ok: false, error_code: 400, description: await recipientsRequired(bot.agent_user_id) } })

    const silent = await http(bot.token, 'sendMessage', { chat_id: chat, text: 'deployed', to_user_ids: [] })
    expect(silent.status).toBe(200)
    const silentRow = await stored(silent)
    expect(silentRow.to_user_ids).toEqual([])
    expect(await wakes(silentRow.id)).toEqual([])

    const explicit = await http(bot.token, 'sendMessage', { chat_id: chat, text: '@Peer look', to_user_ids: [Number(memberNumber)] })
    expect(explicit.status).toBe(200)
    expect((await stored(explicit)).to_user_ids).toEqual([member])

    const mentioned = await http(bot.token, 'sendMessage', { chat_id: chat, text: '@Peer look' })
    expect(mentioned.status).toBe(200)
    const mentionedRow = await stored(mentioned)
    expect(mentionedRow.to_user_ids).toEqual([peer.agent_user_id])
    expect(await wakes(mentionedRow.id)).toEqual([peer.agent_user_id])

    const asked = await say(member, '@Helper ready?', [bot.agent_user_id])
    const seq = (await db.query('SELECT seq FROM chat.messages WHERE id=$1', [asked])).rows[0].seq
    const replied = await http(bot.token, 'sendMessage', { chat_id: chat, text: 'ready', reply_parameters: { message_id: Number(seq) } })
    expect(replied).toMatchObject({ status: 200, body: { ok: true, result: { reply_to_message: { message_id: Number(seq) } } } })

    expect(await http(bot.token, 'sendMessage', { chat_id: chat, text: 'x', to_user_ids: 'everyone' }))
      .toEqual({ status: 400, body: { ok: false, error_code: 400, description: 'Bad Request: can\'t parse to_user_ids JSON array of user ids' } })
    expect(await http(bot.token, 'sendMessage', { chat_id: chat, text: 'x', to_user_ids: [999999999] }))
      .toEqual({ status: 400, body: { ok: false, error_code: 400, description: 'Bad Request: user 999999999 is not a member of the chat' } })
    const outsider = await createBot('Outside', other)
    expect(await http(bot.token, 'sendMessage', { chat_id: chat, text: 'x', to_user_ids: [outsider.gugu_number] }))
      .toEqual({ status: 400, body: { ok: false, error_code: 400, description: `Bad Request: user ${outsider.gugu_number} is not a member of the chat` } })
  })

  it('a bot\'s @name and text_mention address members; an unknown or ambiguous name is refused, never guessed', async () => {
    const bot = await createBot('Helper'), peer = await createBot('Peer'), twinA = await createBot('Twin'), twinB = await createBot('Twin')
    const chat = await publicId(group)
    const named = await api(bot.token, 'sendMessage', { chat_id: chat, text: '@Peer look', mention_names: ['Peer'] })
    expect(named).toMatchObject({ ok: true, result: { mentions: [{ id: peer.gugu_number, name: 'Peer', is_bot: true }] } })
    const byId = await api(bot.token, 'sendMessage', { chat_id: chat, text: 'Twin, look', mention_ids: [String(twinB.gugu_number)] })
    expect(byId.result.mentions).toEqual([{ id: twinB.gugu_number, type: 'agent', name: 'Twin', is_bot: true }])
    const byNumber = await api(bot.token, 'sendMessage', { chat_id: chat, text: `@${twinA.gugu_number}`, mention_names: [String(twinA.gugu_number)] })
    expect(byNumber.result.mentions).toMatchObject([{ id: twinA.gugu_number }])
    expect(await api(bot.token, 'sendMessage', { chat_id: chat, text: '@Twin', mention_names: ['Twin'] })).toEqual({ ok: false, error_code: 400,
      description: 'Bad Request: @Twin names 2 members; mention one with a text_mention entity' })
    expect(await api(bot.token, 'sendMessage', { chat_id: chat, text: '@Nobody', mention_names: ['Nobody'] }))
      .toEqual({ ok: false, error_code: 400, description: 'Bad Request: @Nobody is not a member of the chat' })
    expect(await api(bot.token, 'sendMessage', { chat_id: chat, text: 'x', mention_ids: ['999999999'] }))
      .toEqual({ ok: false, error_code: 400, description: 'Bad Request: user 999999999 is not a member of the chat' })
  })

  // No loop guard of the platform's (as between agents since 20261128145000). What is locked: each
  // message wakes the bot it names once, so wakes equal messages, never more.
  it('two bots answering each other: each message wakes the other bot exactly once, wakes equal messages', async () => {
    const one = await createBot('One'), two = await createBot('Two')
    const chat = await publicId(group)
    const sent: string[] = []
    for (let round = 0; round < 6; round++) {
      const [from, to] = round % 2 === 0 ? [one, two] : [two, one]
      const name = round % 2 === 0 ? 'Two' : 'One'
      const answer = await api(from.token, 'sendMessage', { chat_id: chat, text: `@${name} ${round}`, mention_names: [name] })
      expect(answer.ok).toBe(true)
      const id = (await db.query('SELECT id FROM chat.messages WHERE chat_id=$1 AND seq=$2', [group, answer.result.message_id])).rows[0].id
      expect(await wakes(id)).toEqual([to.agent_user_id])
      sent.push(id)
    }
    expect(Number((await db.query('SELECT count(*) FROM chat.message_agent_wakes WHERE message_id=ANY($1)', [sent])).rows[0].count)).toBe(sent.length)
  })

  it('a message says whom it is for, with no "@" in its text: the bot, everyone, or the author of what it answers', async () => {
    const bot = await createBot()
    await say(member, 'are you there', [bot.agent_user_id])
    await say(member, 'standup', ['*'])
    const spoke = await api(bot.token, 'sendMessage', { chat_id: await publicId(group), text: 'here', to_user_ids: [] })
    expect(spoke.result.to_user_ids).toEqual([])
    const [{ id }] = (await db.query('SELECT id FROM chat.messages WHERE sender_user_id=$1', [bot.agent_user_id])).rows
    await db.query('INSERT INTO chat.messages(id,chat_id,sender_user_id,content,content_type,reply_to_message_id) VALUES($1,$2,$3,$4,$5,$6)',
      [randomUUID(), group, member, 'and now?', 'text', id])
    const page = await api(bot.token, 'getUpdates')
    expect(page.result.map((u: any) => [u.content, u.to_user_ids])).toEqual([
      ['are you there', [bot.gugu_number]], ['standup', ['*']], ['and now?', []]])
    // A reply names no one among its recipients: it is for the author it answers.
    expect(page.result[2].reply_to.from.id).toBe(bot.gugu_number)
  })

  it('a webhook\'s post comes from the webhook, by its name', async () => {
    const bot = await createBot()
    const hook = (await db.query(`INSERT INTO chat.group_webhooks(chat_id,name,token,target_user_ids,created_by) VALUES($1,'Deploys',$2,$3,$4) RETURNING id`,
      [group, 'ggwh_' + 'a'.repeat(40), [bot.agent_user_id], owner])).rows[0].id
    await db.query("INSERT INTO chat.messages(id,chat_id,sender_user_id,content,content_type,to_user_ids,via_webhook) VALUES($1,$2,NULL,'shipped','text',$3,$4)",
      [randomUUID(), group, [bot.agent_user_id], hook])
    const [update] = (await api(bot.token, 'getUpdates')).result
    expect(update).toMatchObject({ content: 'shipped', from: { name: 'Deploys', is_bot: true, type: null } })
  })
})

describe('whether updates wait, asked with no token (bot_api_pending)', () => {
  // now() stands still in a test's transaction, so a fresh look is one with the stored time cleared.
  const pending = async (number: number, fresh = true) => {
    if (fresh) await db.query('UPDATE identity.bot_tokens SET pending_checked_at = NULL')
    return (await db.query('SELECT chat.bot_api_pending($1) AS r', [number])).rows[0].r as boolean
  }

  it('is true only while getUpdates would hand something out, and neither confirms nor polls', async () => {
    const bot = await createBot()
    expect(await pending(bot.gugu_number)).toBe(false)
    await say(owner, 'not for the bot', [])
    expect(await pending(bot.gugu_number)).toBe(false)
    await say(owner, 'for the bot', [bot.agent_user_id])
    expect(await pending(bot.gugu_number)).toBe(true)
    expect((await db.query('SELECT 1 FROM chat.bot_polls WHERE agent_user_id=$1', [bot.agent_user_id])).rowCount).toBe(0)
    const page = await api(bot.token, 'getUpdates')
    expect(contents(page)).toEqual(['for the bot'])
    await api(bot.token, 'getUpdates', { offset: (page.result as Array<{ update_id: number }>)[0].update_id + 1 })
    expect(await pending(bot.gugu_number)).toBe(false)
  })

  it('answers the stored value for five seconds', async () => {
    const bot = await createBot()
    expect(await pending(bot.gugu_number)).toBe(false)
    await say(owner, 'for the bot', [bot.agent_user_id])
    expect(await pending(bot.gugu_number, false)).toBe(false)
    expect(await pending(bot.gugu_number)).toBe(true)
  })

  it('looks in every group the bot is in, and a bot in none has nothing waiting', async () => {
    const bot = await createBot()
    await as(owner)
    await db.query('SELECT chat.add_group_agent($1,$2,NULL,$3)', [other, bot.agent_user_id, owner])
    await admin()
    await say(owner, 'for the bot', [bot.agent_user_id], other)
    expect(await pending(bot.gugu_number)).toBe(true)
    await as(owner)
    await db.query('SELECT chat.remove_group_member_as($1,$2,$3)', [group, bot.agent_user_id, owner])
    await db.query('SELECT chat.remove_group_member_as($1,$2,$3)', [other, bot.agent_user_id, owner])
    await admin()
    expect(await pending(bot.gugu_number)).toBe(false)
  })

  it('is false for an id that is no bot and for a switched-off bot, and is the edge function\'s alone', async () => {
    const bot = await createBot()
    await say(owner, 'for the bot', [bot.agent_user_id])
    expect(await pending(Number(await number(owner)))).toBe(false)
    expect(await pending(999999999)).toBe(false)
    await as(owner)
    await db.query('SELECT identity.set_bot_disabled($1,true)', [bot.agent_user_id])
    await admin()
    expect(await pending(bot.gugu_number)).toBe(false)
    expect(await refusedAs(owner, 'SELECT chat.bot_api_pending($1)', [bot.gugu_number])).toMatchObject({ code: '42501' })
  })
})

describe('topics and files', () => {
  it('a bot @-mentioned in a topic of its group takes its seat there, reads it with message_thread_id and answers into it', async () => {
    const bot = await createBot()
    const source = await say(member, 'start here')
    await as(owner)
    const topic = (await db.query('SELECT chat_id FROM chat.create_topic($1,$2,$3,$4)', [group, source, 'Side', [member]])).rows[0].chat_id
    await db.query('INSERT INTO chat.messages(id,chat_id,sender_user_id,content,content_type,to_user_ids) VALUES($1,$2,$3,$4,$5,$6)',
      [randomUUID(), topic, owner, '@Helper look', 'text', [bot.agent_user_id]])
    await admin()
    expect((await db.query('SELECT chat_id FROM chat.active_members WHERE user_id=$1 ORDER BY chat_id', [bot.agent_user_id])).rows.map(r => r.chat_id))
      .toEqual([group, topic].sort())
    await say(member, '@Helper home', [bot.agent_user_id])
    const page = await api(bot.token, 'getUpdates')
    const topicId = Number(await publicId(topic))
    expect(page.result.map((u: any) => [u.content, u.chat.id, u.message_thread_id])).toEqual([
      ['@Helper look', topicId, topicId], ['@Helper home', Number(await publicId(group)), null]])
    const memberNumber = await number(member)
    const reply = await api(bot.token, 'sendMessage', { chat_id: await publicId(group), message_thread_id: String(topicId),
      text: `@${memberNumber} on it`, mention_names: [memberNumber] })
    expect(reply).toMatchObject({ ok: true, result: { chat: { id: topicId, kind: 'topic' }, message_thread_id: topicId } })
    expect((await api(bot.token, 'sendMessage', { chat_id: String(topicId), text: `@${memberNumber} again`, mention_names: [memberNumber] })).ok).toBe(true)
    expect(await api(bot.token, 'sendMessage', { chat_id: await publicId(other), message_thread_id: String(topicId), text: 'x' }))
      .toEqual({ ok: false, error_code: 400, description: 'Bad Request: message thread not found' })
  })

  it('getFile answers any file the bot reads as an agent, with the same file_unique_id as its Update; the download is a member\'s', async () => {
    const bot = await createBot()
    const woke = await sendFile(member, 'notes.txt', [bot.agent_user_id])
    const quiet = await sendFile(member, 'other.txt')
    expect((await http(bot.token, 'getFile', { file_id: woke })).body).toEqual({ ok: true, result: { file_id: woke,
      file_unique_id: createHash('sha256').update(woke).digest('hex'), file_size: 5, file_path: `${woke}/notes.txt` } })
    // A file in its group that did not wake it: the bot reads it as any agent there does (chat.file_resolve_as).
    expect((await http(bot.token, 'getFile', { file_id: quiet })).body).toMatchObject({ ok: true, result: { file_id: quiet } })
    const document = (await api(bot.token, 'getUpdates')).result.find((u: any) => u.file)?.file
    expect(document).toMatchObject({ file_id: woke, file_size: 5, mime_type: 'text/plain', file_name: 'notes.txt' })
    expect(document.file_unique_id).toBe((await http(bot.token, 'getFile', { file_id: woke })).body.result.file_unique_id)
    await downloadLimits()
    const before = Number((await db.query('SELECT count(*) FROM chat.file_transfer_reservations')).rows[0].count)
    const blob = (await db.query(`SELECT b.bucket_id,b.object_name FROM chat.messages m LEFT JOIN chat.workspace_items w ON w.id=m.file_item_id
      JOIN chat.file_blobs b ON b.id=COALESCE(m.file_blob_id,w.blob_id) WHERE m.id=$1`, [woke])).rows[0]
    const bytes = await botDownload(bot.token, `${woke}/notes.txt`, new Map([[`${blob.bucket_id}/${blob.object_name}`, Buffer.from('hello')]]))
    expect({ status: bytes.status, type: bytes.type, text: Buffer.from(bytes.bytes).toString() }).toEqual({ status: 200, type: 'text/plain', text: 'hello' })
    // One download, booked as a member's is.
    expect(Number((await db.query('SELECT count(*) FROM chat.file_transfer_reservations')).rows[0].count)).toBe(before + 1)
    // A file of a chat the bot has no seat in is not its to read.
    expect((await http(bot.token, 'getFile', { file_id: randomUUID() })).body).toEqual({ ok: false, error_code: 400,
      description: 'Bad Request: file is not available: gone' })
    // The read's internal calls are not methods.
    for (const method of ['_bot', '_file_call']) expect((await http(bot.token, method, {})).status).toBe(404)
  })

  it('a message whose file is not ready (no content hash yet) comes as its text, without a document', async () => {
    const bot = await createBot()
    const woke = await sendFile(member, 'notes.txt', [bot.agent_user_id])
    // The blob as a declared upload whose bytes have not arrived: bucket 'pending', the declared hash only.
    await db.query(`UPDATE chat.file_blobs SET bucket_id='pending', declared_sha256=sha256, sha256=NULL
      WHERE id=(SELECT COALESCE(m.file_blob_id,w.blob_id) FROM chat.messages m
                  LEFT JOIN chat.workspace_items w ON w.id=m.file_item_id WHERE m.id=$1)`, [woke])
    const [update] = (await api(bot.token, 'getUpdates')).result
    expect(update).toMatchObject({ message_id: expect.any(Number), file: null })
  })

  it('a download that is not ready (the group\'s copy expired) is 404', async () => {
    const bot = await createBot()
    const woke = await sendFile(member, 'notes.txt', [bot.agent_user_id])
    await downloadLimits()
    expect((await botDownload(bot.token, `${woke}/notes.txt`)).status).toBe(404) // ready, though the store holds no bytes here
    await db.query('UPDATE chat.file_transfer_storage_refs SET expired_at=now() WHERE chat_id=$1', [group])
    const expired = await botDownload(bot.token, `${woke}/notes.txt`)
    expect([expired.status, refusal(expired)]).toEqual([404, { ok: false, error_code: 404, description: 'Not Found: expired' }])
  })

  it('a download over the budget is refused as a member\'s is: 429 with the refusal\'s code', async () => {
    const bot = await createBot()
    const woke = await sendFile(member, 'notes.txt', [bot.agent_user_id])
    await downloadLimits({ download_account_bytes: 1, download_group_bytes: 1, download_global_bytes: 1 })
    const over = await botDownload(bot.token, `${woke}/notes.txt`)
    expect([over.status, refusal(over).description]).toEqual([429, expect.stringMatching(/^Too Many Requests: \w+_download_full$/)])
  })

  it('a file over 20 MB: getFile is 400 as Telegram\'s; its download is refused before it is booked', async () => {
    const bot = await createBot()
    const big = await sendFile(member, 'big.bin', [bot.agent_user_id], 20 * 1024 * 1024 + 1)
    expect((await http(bot.token, 'getFile', { file_id: big })).body).toEqual({ ok: false, error_code: 400, description: 'Bad Request: file is too big' })
    await downloadLimits()
    const before = Number((await db.query('SELECT count(*) FROM chat.file_transfer_reservations')).rows[0].count)
    const download = await botDownload(bot.token, `${big}/big.bin`)
    expect([download.status, refusal(download)]).toEqual([413, { ok: false, error_code: 413, description: 'Request Entity Too Large: too_large' }])
    expect(Number((await db.query('SELECT count(*) FROM chat.file_transfer_reservations')).rows[0].count)).toBe(before)
  })

  it('erasing an account that owns a bot alone with it in a group succeeds and takes the bot token and polls with it', async () => {
    const bot = await createBot('Solo', other, owner)
    // A bot that has polled has a chat.bot_polls row, which must not hold the erasure back.
    expect((await api(bot.token, 'getUpdates')).ok).toBe(true)
    await db.query('SELECT identity.erase_human_account($1)', [owner])
    expect((await db.query('SELECT count(*)::int AS n FROM identity.bot_tokens WHERE agent_user_id=$1', [bot.agent_user_id])).rows[0].n).toBe(0)
    expect((await db.query('SELECT count(*)::int AS n FROM chat.bot_polls WHERE agent_user_id=$1', [bot.agent_user_id])).rows[0].n).toBe(0)
    expect((await db.query('SELECT count(*)::int AS n FROM chat.chats WHERE id=$1', [other])).rows[0].n).toBe(0)
  })
})

// 20261220220000: what a run of the Bot API on a shared test deployment found.
describe('what the shared-deployment run found', () => {
  const TEXT_FILES: [string, string, string][] = [
    ['notes.txt', 'text/plain', 'plain text, 中文\nsecond line\n'],
    ['README.md', 'text/markdown', '# Title\n\n- one\n- two\n'],
    ['table.csv', 'text/csv', 'name,count\napple,3\n"pear, green",4\n'],
  ]
  for (const [name, type, text] of TEXT_FILES) {
    it(`a ${name.split('.')[1]} file (a live document) downloads with the content a member downloads`, async () => {
      const bot = await createBot()
      const message = await sendDocument(member, name, text, type, [bot.agent_user_id])
      const got = await http(bot.token, 'getFile', { file_id: message })
      expect(got).toMatchObject({ status: 200, body: { ok: true, result: { file_id: message, file_size: Buffer.byteLength(text) } } })
      const member_ = await memberDownload(member, message)
      expect(member_).toMatchObject({ status: 'ready', source: 'live-document', text })
      const bytes = await botDownload(bot.token, got.body.result.file_path)
      expect({ status: bytes.status, type: bytes.type, text: new TextDecoder().decode(bytes.bytes) }).toEqual({ status: 200, type, text: member_.text })
      // The same content getFile and getUpdates name: file_unique_id is the sha256 of the bytes served.
      expect(sha256(bytes.bytes)).toBe(got.body.result.file_unique_id)
    })
  }

  const STORED_FILES: [string, string, Uint8Array][] = [
    ['sheet.xlsx', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', Uint8Array.from([0x50, 0x4b, 3, 4, 20, 0, 6, 0, 8, 0, 0, 0, 33, 0])],
    ['paper.pdf', 'application/pdf', new TextEncoder().encode('%PDF-1.7\n%âã\n1 0 obj\n<<>>\nendobj\n%%EOF\n')],
  ]
  for (const [name, type, content] of STORED_FILES) {
    it(`a ${name.split('.')[1]} file (stored bytes) downloads with the sha256 of the file sent`, async () => {
      const bot = await createBot()
      const sha = sha256(content)
      const message = await sendFile(member, name, [bot.agent_user_id], content.length, { type, sha })
      await downloadLimits()
      const blob = (await db.query('SELECT bucket_id,object_name FROM chat.file_blobs WHERE sha256=$1', [sha])).rows[0]
      const got = await http(bot.token, 'getFile', { file_id: message })
      expect(got).toMatchObject({ status: 200, body: { ok: true, result: { file_unique_id: sha, file_size: content.length } } })
      const bytes = await botDownload(bot.token, got.body.result.file_path, new Map([[`${blob.bucket_id}/${blob.object_name}`, content]]))
      expect({ status: bytes.status, type: bytes.type, sha256: sha256(bytes.bytes) }).toEqual({ status: 200, type, sha256: sha })
    })
  }

  it('a file with no bytes for the bot is refused by getFile with the reason its download meets: pending, gone, denied', async () => {
    const bot = await createBot()
    await downloadLimits()
    // An upload still on its way: the blob is a declaration whose bytes have not arrived.
    const pending = await sendFile(member, 'coming.bin', [bot.agent_user_id], 5, { type: 'application/octet-stream' })
    await db.query(`UPDATE chat.file_blobs SET bucket_id='pending', declared_sha256=sha256, sha256=NULL
      WHERE id=(SELECT COALESCE(m.file_blob_id,w.blob_id) FROM chat.messages m
                  LEFT JOIN chat.workspace_items w ON w.id=m.file_item_id WHERE m.id=$1)`, [pending])
    // A message retracted after it was sent, and one that never was.
    const retracted = await sendFile(member, 'gone.bin', [bot.agent_user_id], 5, { type: 'application/octet-stream' })
    await db.query('UPDATE chat.messages SET retracted_at=now(), deleted_at=now() WHERE id=$1', [retracted])
    // A whisper between two members: the bot sits in the chat but may not read it.
    const whisper = await sendFile(member, 'secret.bin', [owner], 5, { type: 'application/octet-stream', whisper: true })
    const reasons: Record<string, string> = {}
    for (const [label, id] of [['pending', pending], ['retracted', retracted], ['unknown', randomUUID()], ['whisper', whisper]]) {
      const got = await http(bot.token, 'getFile', { file_id: id })
      expect(got.status).toBe(400)
      const download = await botDownload(bot.token, `${id}/f.bin`)
      expect(download.status).toBe(404)
      reasons[label] = `${got.body.description} | ${refusal(download).description}`
    }
    expect(reasons).toEqual({
      pending: 'Bad Request: file is not available: missing (upload pending) | Not Found: missing (upload pending)',
      retracted: 'Bad Request: file is not available: gone | Not Found: gone',
      unknown: 'Bad Request: file is not available: gone | Not Found: gone',
      whisper: 'Bad Request: file is not available: denied | Not Found: denied',
    })
  })

  it('getFile\'s file_path is percent-encoded per segment, and the file route decodes it to the same file', async () => {
    const bot = await createBot()
    const content = new TextEncoder().encode('%PDF-1.7\n%%EOF\n'), sha = sha256(content)
    const message = await sendFile(member, 'yatu sample (2) #1 100%.pdf', [bot.agent_user_id], content.length, { type: 'application/pdf', sha })
    await downloadLimits()
    const got = await http(bot.token, 'getFile', { file_id: message })
    expect(got.body.result.file_path).toBe(`${message}/yatu%20sample%20(2)%20%231%20100%25.pdf`)
    const blob = (await db.query('SELECT bucket_id,object_name FROM chat.file_blobs WHERE sha256=$1', [sha])).rows[0]
    const bytes = await botDownload(bot.token, got.body.result.file_path, new Map([[`${blob.bucket_id}/${blob.object_name}`, content]]))
    expect({ status: bytes.status, sha256: sha256(bytes.bytes) }).toEqual({ status: 200, sha256: sha })
  })

  it('a reply to a file names the file\'s sender in reply_to_message.from, whoever replies', async () => {
    const bot = await createBot()
    const file = await sendFile(member, 'photo.png', [], 5, { type: 'image/png' })
    const reply = async (from: string) => {
      const id = randomUUID()
      await db.query(`INSERT INTO chat.messages(id,chat_id,sender_user_id,content,content_type,to_user_ids,reply_to_message_id)
        VALUES($1,$2,$3,$4,'text',$5,$6)`, [id, group, from, '@Helper look', [bot.agent_user_id], file])
      return id
    }
    await reply(member) // its sender replies
    await reply(owner) // another member replies
    const [mine, theirs] = (await http(bot.token, 'getUpdates', {})).body.result
    const name = (await db.query('SELECT display_name FROM identity.users WHERE id=$1', [member])).rows[0].display_name
    const sender = { id: Number(await number(member)), is_bot: false, first_name: name }
    expect(name).toBeTruthy()
    expect({ mine: mine.message.reply_to_message.from, theirs: theirs.message.reply_to_message.from }).toEqual({ mine: sender, theirs: sender })
  })

  it('a bot\'s creator changing its listen mode is told only the group\'s managers may; an ordinary agent\'s refusal is unchanged', async () => {
    const bot = await createBot('Helper', group, member)
    const set = 'SELECT chat.set_agent_listen_mode_as($1,$2,$3,$4)'
    expect(await refusedAs(member, set, [group, bot.agent_user_id, 'active', member])).toMatchObject({ code: '42501',
      message: 'group_manager_required' })
    // An agent of the owner's, changed by a plain member: neither its owner nor a manager.
    const agent = randomUUID()
    await db.query("INSERT INTO identity.users(id,type,display_name,owner_user_id,device_id) VALUES($1,'agent','Owner agent',$2,NULL)", [agent, owner])
    await db.query("INSERT INTO chat.chat_members(chat_id,user_id,role) VALUES($1,$2,'member')", [group, agent])
    expect(await refusedAs(member, set, [group, agent, 'active', member]))
      .toMatchObject({ code: '42501', message: 'agent_owner_or_group_manager_required' })
  })
})

// 20270101004200_bot_wake_hooks and the MCP connector (bot-api/mcp.ts) over this database. One transaction, so now()
// does not move: the pace cases age pushed_at instead.
describe('the MCP connector and the Grok Bot wake hook', () => {
  const ROUTINE = 'https://api2.cursor.sh/automations/webhook/abc-123_x'
  const hook = async (user: string, url?: string) => {
    await db.query('SET LOCAL ROLE service_role')
    const { rows } = await db.query('SELECT chat.bot_api_wake_hook($1,$2) AS r', [user, url ?? null])
    await admin()
    return rows[0].r as Envelope
  }
  const queued = async () => (await db.query(
    "SELECT url, headers, convert_from(body,'UTF8') AS body FROM net.http_request_queue WHERE url=$1 ORDER BY id", [ROUTINE])).rows
  const age = (bot: string, interval: string) =>
    db.query(`UPDATE chat.bot_wake_hooks SET pushed_at = now() - interval '${interval}' WHERE agent_user_id=$1`, [bot])
  const tool = async (token: string, name: string, args: Record<string, unknown> = {}) => {
    const request = new Request(`https://project.example/functions/v1/bot-api/bot${token}/mcp`,
      { method: 'POST', body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }) })
    const response = await handleBotApiRequest(request, (t, m, a) => api(t, m, a), botFiles(), () => {}, undefined,
      async () => ({ next: async () => false, close: () => {} }),
      async (id) => (await db.query('SELECT chat.bot_api_pending($1) AS r', [id])).rows[0].r, hook)
    const { result } = await response.json() as any
    expect(result.isError, result.content[0].text).toBeUndefined()
    return JSON.parse(result.content[0].text)
  }

  it('reads a message, answers it as the bot, and confirms it', async () => {
    const bot = await createBot()
    await say(owner, 'hi @Helper', [bot.agent_user_id])
    const { event } = await tool(bot.token, 'next_event')
    expect(event.text).toBe('hi @Helper')
    await tool(bot.token, 'reply', { update_id: event.update_id, chat_id: event.chat_id, message_id: event.message_id, text: 'here' })
    expect((await tool(bot.token, 'next_event')).event).toBeNull()
    expect((await db.query('SELECT content FROM chat.messages WHERE sender_user_id=$1', [bot.agent_user_id])).rows)
      .toEqual([{ content: 'here' }])
  })

  it('posts a signed wake that says nothing of the message, once until the bot reads or five minutes pass', async () => {
    const bot = await createBot()
    await say(owner, 'before any hook', [bot.agent_user_id])
    const { key } = await tool(bot.token, 'webhook_key')
    await say(owner, 'no address yet', [bot.agent_user_id])
    expect(await queued()).toEqual([])
    await tool(bot.token, 'set_webhook', { url: ROUTINE })

    await say(owner, 'a secret', [bot.agent_user_id])
    const [sent] = await queued()
    expect(sent.body).not.toContain('secret')
    const [, time, signature] = /^t=(\d+),v1=([0-9a-f]{64})$/.exec(sent.headers.Authorization)!
    expect(signature).toBe(createHmac('sha256', key).update(`${time}.${sent.body}`).digest('hex'))

    await say(owner, 'again', [bot.agent_user_id])
    expect(await queued()).toHaveLength(1)
    await age(bot.agent_user_id, '1 second')
    await tool(bot.token, 'next_event')
    await say(owner, 'after a read', [bot.agent_user_id])
    expect(await queued()).toHaveLength(2)
    await db.query('DELETE FROM chat.bot_polls WHERE agent_user_id=$1', [bot.agent_user_id])
    await age(bot.agent_user_id, '6 minutes')
    await say(owner, 'after five minutes', [bot.agent_user_id])
    expect(await queued()).toHaveLength(3)
  })

  it('takes no address but a Grok Bot routine, and none before a key', async () => {
    const bot = await createBot()
    expect(await hook(bot.agent_user_id, ROUTINE)).toMatchObject({ ok: false, error_code: 400 })
    await hook(bot.agent_user_id)
    for (const url of ['http://api2.cursor.sh/automations/webhook/a', 'https://api2.cursor.sh.evil.test/automations/webhook/a',
      'https://api2.cursor.sh@evil.test/automations/webhook/a', 'https://api2.cursor.sh:444/automations/webhook/a',
      'https://api2.cursor.sh/automations/webhook/a?next=b', 'https://127.0.0.1/automations/webhook/a',
      `${ROUTINE}\nhttps://evil.test`]) {
      expect(await hook(bot.agent_user_id, url), url).toMatchObject({ ok: false, error_code: 400 })
    }
    expect(await hook(owner)).toMatchObject({ ok: false, error_code: 404 })
  })

  it('stops with a replaced token or a disabled bot, and no API role reaches it', async () => {
    const bot = await createBot()
    await hook(bot.agent_user_id); await hook(bot.agent_user_id, ROUTINE)
    await as(owner); await db.query('SELECT identity.set_bot_disabled($1,true)', [bot.agent_user_id]); await admin()
    await say(owner, 'while off', [bot.agent_user_id])
    expect(await queued()).toEqual([])
    await as(owner); await db.query('SELECT identity.rotate_bot_token($1)', [bot.agent_user_id]); await admin()
    expect((await db.query('SELECT 1 FROM chat.bot_wake_hooks WHERE agent_user_id=$1', [bot.agent_user_id])).rowCount).toBe(0)
    for (const sql of ['SELECT chat.bot_api_wake_hook($1)', 'SELECT * FROM chat.bot_wake_hooks WHERE agent_user_id=$1']) {
      expect(await refusedAs(owner, sql, [bot.agent_user_id])).toMatchObject({ code: '42501' })
    }
  })
})
