import { createFixtureGroup } from '../../support/groupFixture'
import { createHash, randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'

/**
 * 群文件夹里的文件按引用发成附件、新内容发给那个文件(一个文件 = 一个对象,迁移 20261203000000_one_file_one_object):
 *   · chat.attachment_share:同一个会话里消息就是关于那个文件的,不搬字节、不建条目;选了只读而它可写 ⇒「附件」里一个只读副本
 *     (同一份字节);另一个会话的文件 ⇒ 那里「附件」里一个新文件,read_only 继承它(或按发送者选的);文本文件带上它此刻的正文;
 *   · chat.attachment_commit 带 p_item_id + p_expected_updated_at:上传成为那个文件的内容、消息关于它;字节一样 ⇒ 不变;
 *     读到以后被改过 ⇒ 拒,什么都不留;只读文件 ⇒ 拒(file_read_only);
 *   · read_only 在文件生成时定(attachment_commit / attachment_place 的 p_read_only),之后谁都不能改;
 *   · chat.attachment_forward 转进放着这个文件的会话 ⇒ 同一个文件;别的会话 ⇒ 新文件,read_only 相同;
 *   · messages.file_version 是 1(有文件)或 NULL(@@@legacy-shim);message_history_as / message_search_as 照旧回这两列。
 * 每条否定配正对照;每条用例 BEGIN…ROLLBACK。
 */
interface DatabaseClient {
  connect(): Promise<void>
  end(): Promise<void>
  query<Row = Record<string, unknown>>(sql: string, values?: unknown[]): Promise<{ rows: Row[]; rowCount: number | null }>
}
const { Client } = createRequire(import.meta.url)('pg') as {
  Client: new (config: { connectionString: string }) => DatabaseClient
}
let database: DatabaseClient
let owner: string
let member: string
let outsider: string
let agent: string

async function asUser(id: string) {
  await database.query('SET LOCAL role TO authenticated')
  await database.query("SELECT set_config('request.jwt.claims', $1, true)", [JSON.stringify({ sub: id, role: 'authenticated' })])
}
async function asServiceRole() {
  await database.query('SET LOCAL role TO service_role')
}
async function asOwner() {
  await database.query('RESET role')
}
async function fails(sql: string, values: unknown[] = []): Promise<string> {
  await database.query('SAVEPOINT expected_failure')
  try {
    await database.query(sql, values)
  } catch (error) {
    await database.query('ROLLBACK TO SAVEPOINT expected_failure')
    const e = error as Error & { hint?: string; code?: string; detail?: string }
    return `${e.message} | hint: ${e.hint ?? ''} | code: ${e.code ?? ''} | detail: ${e.detail ?? ''}`
  }
  await database.query('RELEASE SAVEPOINT expected_failure')
  throw new Error(`expected failure, but succeeded: ${sql}`)
}
async function human(name: string): Promise<string> {
  await asOwner()
  const id = randomUUID()
  await database.query(`INSERT INTO auth.users (id,aud,role,email,raw_app_meta_data,raw_user_meta_data,created_at,updated_at)
    VALUES ($1,'authenticated','authenticated',$2,'{"provider":"email","providers":["email"]}','{}',now(),now())`,
  [id, `${id}@attachment-share.invalid`])
  await database.query(`INSERT INTO identity.users (id, type, display_name) VALUES ($1,'human',$2)
    ON CONFLICT (id) DO UPDATE SET display_name = EXCLUDED.display_name`, [id, name])
  await database.query(`INSERT INTO identity.gugu_devices (device_id,user_id,label,hostname,platform)
    VALUES ($1,$2,'attachment-share fixture','fixture','darwin')`, [`dev-${id}`, id])
  return id
}
async function agentOf(ownerId: string, name: string): Promise<string> {
  await asOwner()
  const id = randomUUID()
  await database.query(`INSERT INTO identity.users (id, type, display_name, owner_user_id, agent_public, device_id)
    VALUES ($1,'agent',$2,$3,true,$4)`, [id, name, ownerId, `dev-${ownerId}`])
  return id
}
async function newGroup(creator: string, initial: string[]): Promise<string> {
  const id = randomUUID()
  await asUser(creator)
  await createFixtureGroup(database, [
    id, 'Attachment share', creator, JSON.stringify(initial.map((user_id) => ({ user_id, role: 'member' }))),
  ])
  await asOwner()
  return id
}
/** A chat of another kind (a direct one), or a group whose members are put in directly, as the server does. */
async function chatOf(kind: 'dm' | 'group', members: string[]): Promise<string> {
  await asOwner()
  const id = randomUUID()
  await database.query(`INSERT INTO chat.chats (id, kind, name, creator_user_id) VALUES ($1,$2,NULL,$3)`, [id, kind, members[0]])
  // A group needs its one human owner (a deferred check): the first one.
  for (const [i, user] of members.entries()) {
    await database.query(`INSERT INTO chat.chat_members (chat_id,user_id,role) VALUES ($1,$2,$3)`, [id, user, kind === 'group' && i === 0 ? 'owner' : 'member'])
  }
  return id
}
const PPTX = 'application/vnd.openxmlformats-officedocument.presentationml.presentation'
const sha = (text: string) => createHash('sha256').update(text).digest('hex')
/** What the attachments function does once it has read the bytes: an upload registered for `by` (service_role). */
async function upload(by: string, content: string, type = 'image/png', size = 1234): Promise<{ key: string; blob: string }> {
  const key = `staging/${by}/${randomUUID()}`
  await asServiceRole()
  const { rows } = await database.query<{ blob_id: string }>('SELECT * FROM chat.file_blob_register($1,$2,$3,$4,$5,$6,$7)', [by, key, sha(content), size, type, 640, 480])
  await asOwner()
  return { key, blob: rows[0]!.blob_id }
}
type Message = { id: string; chat_id: string; sender_user_id: string; content: string; content_type: string; file_item_id: string | null; file_version: number | null; forwarded_from_message_id: string | null }
const COMMIT = 'SELECT * FROM chat.attachment_commit($1,$2,$3,$4,$5,$6,NULL,NULL,false,$7,p_read_only=>$8)'
async function commit(caller: string, key: string, messageId: string, chatId: string, sender: string, name: string, opts: { to?: string[]; whisper?: boolean; readOnly?: boolean } = {}): Promise<Message> {
  await asUser(caller)
  const { rows } = await database.query<Message>(COMMIT, [key, messageId, chatId, sender, name, opts.to ?? [], opts.whisper ?? false, opts.readOnly ?? false])
  await asOwner()
  return rows[0]!
}
type Item = { id: string; chat_id: string; parent_id: string | null; filename: string; kind: string; blob_id: string | null; pointer: string | null; created_by: string; source_message_ids: string[]; version: number; size_bytes: string; content_type: string; read_only: boolean; inline_text: string | null; updated_at: string }
async function item(id: string): Promise<Item> {
  await asOwner()
  // updated_at as text: a JavaScript Date keeps milliseconds only, and a writer names the stamp to the microsecond.
  return (await database.query<Item>('SELECT id, chat_id, parent_id, filename, kind, blob_id, chat.file_blob_pointer(blob_id) AS pointer, created_by, source_message_ids, version, size_bytes, content_type, read_only, inline_text, updated_at::text AS updated_at FROM chat.workspace_items WHERE id = $1', [id])).rows[0]!
}
async function attachmentsFolder(chatId: string): Promise<string | null> {
  await asOwner()
  return (await database.query<{ id: string }>(`SELECT id FROM chat.workspace_items WHERE chat_id = $1 AND system_role = 'attachments'`, [chatId])).rows[0]?.id ?? null
}
async function inAttachments(chatId: string): Promise<string[]> {
  const folder = await attachmentsFolder(chatId)
  if (!folder) return []
  return (await database.query<{ filename: string }>('SELECT filename FROM chat.workspace_items WHERE parent_id = $1 ORDER BY filename', [folder])).rows.map((r) => r.filename)
}
async function consumed(key: string): Promise<string | null> {
  await asOwner()
  return (await database.query<{ message_id: string | null }>('SELECT message_id FROM chat.file_blob_uploads WHERE staging_key = $1', [key])).rows[0]!.message_id
}
const envelope = (name: string, type: string, size: number) =>
  `[附件] ${name} (${type})\n[Size] ${size}\n[Kind] ${type.startsWith('image/') ? 'image' : 'file'}`
const SEND = 'SELECT * FROM chat.send_message_idempotent($1,$2,$3,$4,$5,$6,NULL,NULL,false,false,NULL,$7,$8,NULL)'
/** New content for a folder file: the upload, the file, and the stamp (updated_at) its sender read it at. */
const COMMIT_CONTENT = 'SELECT * FROM chat.attachment_commit($1,$2,$3,$4,$5,$6,NULL,NULL,false,false,NULL,NULL,$7,p_expected_updated_at=>$8::timestamptz)'
/** @@@legacy-shim: a client released before one file = one object names only the version it read. */
const COMMIT_LEGACY = 'SELECT * FROM chat.attachment_commit($1,$2,$3,$4,$5,$6,NULL,NULL,false,false,NULL,NULL,$7,$8)'
const SHARE = 'SELECT * FROM chat.attachment_share($1,$2,$3,$4,$5)'
const SHARE_WITH = 'SELECT * FROM chat.attachment_share($1,$2,$3,$4,$5,p_text=>$6,p_read_only=>$7)'
const FORWARD = 'SELECT * FROM chat.attachment_forward($1,$2,$3,$4)'
const FORWARD_TEXT = 'SELECT * FROM chat.attachment_forward($1,$2,$3,$4,p_text=>$5)'
async function newContent(caller: string, key: string, messageId: string, chatId: string, sender: string, itemId: string, stamp: string | null): Promise<Message> {
  await asUser(caller)
  const { rows } = await database.query<Message>(COMMIT_CONTENT, [key, messageId, chatId, sender, 'ignored.bin', [], itemId, stamp])
  await asOwner()
  return rows[0]!
}
async function share(caller: string, itemId: string, messageId: string, chatId: string, sender: string, opts: { text?: string; readOnly?: boolean } = {}): Promise<Message> {
  await asUser(caller)
  const { rows } = opts.text === undefined && opts.readOnly === undefined
    ? await database.query<Message>(SHARE, [itemId, messageId, chatId, sender, []])
    : await database.query<Message>(SHARE_WITH, [itemId, messageId, chatId, sender, [], opts.text ?? null, opts.readOnly ?? false])
  await asOwner()
  return rows[0]!
}
async function forward(caller: string, source: string, messageId: string, chatId: string, text?: string): Promise<Message> {
  await asUser(caller)
  const { rows } = text === undefined
    ? await database.query<Message>(FORWARD, [source, messageId, chatId, caller])
    : await database.query<Message>(FORWARD_TEXT, [source, messageId, chatId, caller, text])
  await asOwner()
  return rows[0]!
}
/** A text document of the folder (written directly, as the file service's door does). */
async function document(chatId: string, text: string, readOnly = false): Promise<string> {
  await asOwner()
  const { rows: [doc] } = await database.query<{ id: string }>(
    `INSERT INTO chat.workspace_items (chat_id, kind, filename, content_type, inline_text, size_bytes, created_by, read_only)
     VALUES ($1,'document','周报.md','text/markdown',$2,octet_length($2),$3,$4) RETURNING id`, [chatId, text, owner, readOnly])
  return doc!.id
}
async function itemCount(chatId: string): Promise<number> {
  await asOwner()
  return Number((await database.query<{ n: string }>(`SELECT count(*) AS n FROM chat.workspace_items WHERE chat_id = $1 AND kind = 'file'`, [chatId])).rows[0]!.n)
}
async function topicIn(chatId: string): Promise<string> {
  await asOwner()
  const anchor = randomUUID(), id = randomUUID()
  await database.query(`INSERT INTO chat.messages(id,chat_id,sender_user_id,content) VALUES ($1,$2,$3,'source message')`, [anchor, chatId, owner])
  await database.query(`INSERT INTO chat.chats(id,kind,name,creator_user_id,source_chat_id,source_message_id) VALUES ($1,'topic','topic',$2,$3,$4)`, [id, owner, chatId, anchor])
  await database.query(`INSERT INTO chat.chat_members(chat_id,user_id,role) VALUES ($1,$2,'owner')`, [id, owner])
  return id
}

beforeAll(async () => {
  const url = new URL(process.env.GUGU_INTEGRATION_DATABASE_URL ?? process.env.GUGU_DATABASE_URL ?? '')
  if (!['postgres:', 'postgresql:'].includes(url.protocol) || !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) {
    throw new Error('attachmentShare.test requires a loopback PostgreSQL database')
  }
  database = new Client({ connectionString: url.href })
  await database.connect()
})
afterAll(async () => { await database?.end() })
beforeEach(async () => {
  await database.query('BEGIN')
  owner = await human('Owner')
  member = await human('Member')
  outsider = await human('Outsider')
  agent = await agentOf(owner, 'Owner Agent')
})
afterEach(async () => {
  if (!database) return
  try {
    await asOwner()
    await database.query('SET CONSTRAINTS ALL IMMEDIATE')
  } finally {
    await database.query('ROLLBACK')
  }
})

describe('按引用发(chat.attachment_share)', () => {
  it('同一个会话:消息就是关于那个文件的,不建条目、不登记上传;以自己在群里的 agent 发也一样', async () => {
    const group = await newGroup(owner, [member, agent])
    const sent = await commit(owner, (await upload(owner, `deck-${randomUUID()}`, PPTX, 5000)).key, randomUUID(), group, owner, 'deck.pptx')
    const before = await itemCount(group)
    const id = randomUUID()
    const shared = await share(owner, sent.file_item_id!, id, group, agent)
    expect(shared).toMatchObject({ id, chat_id: group, sender_user_id: agent, content_type: 'attachment', file_item_id: sent.file_item_id, file_version: 1,
      forwarded_from_message_id: null, content: envelope('deck.pptx', PPTX, 5000) })
    expect(await itemCount(group), '不建条目').toBe(before)
    // 重试同一条消息:回同一条。
    expect(await share(owner, sent.file_item_id!, id, group, agent)).toMatchObject({ id, file_version: 1 })
  })

  it('文件换了内容以后再发:信封是它现在的样子;早先那条消息的正文发出时就定了,指的仍是同一个文件', async () => {
    const group = await newGroup(owner, [member])
    const sent = await commit(owner, (await upload(owner, `v1-${randomUUID()}`, PPTX, 100)).key, randomUUID(), group, owner, 'deck.pptx')
    const next = await upload(owner, `v2-${randomUUID()}`, PPTX, 200)
    const changed = await newContent(owner, next.key, randomUUID(), group, owner, sent.file_item_id!, (await item(sent.file_item_id!)).updated_at)
    expect(changed).toMatchObject({ file_item_id: sent.file_item_id, file_version: 1, content: envelope('deck.pptx', PPTX, 200) })
    expect(await share(member, sent.file_item_id!, randomUUID(), group, member)).toMatchObject({ file_item_id: sent.file_item_id, file_version: 1, content: envelope('deck.pptx', PPTX, 200) })
    const first = (await database.query<Message>('SELECT * FROM chat.messages WHERE id = $1', [sent.id])).rows[0]!
    expect(first).toMatchObject({ file_item_id: sent.file_item_id, file_version: 1, content: envelope('deck.pptx', PPTX, 100) })
    expect(await item(sent.file_item_id!)).toMatchObject({ version: 1, blob_id: next.blob })
  })

  it('话题:关于来源群文件夹里的那个文件(不在「附件」里另建)', async () => {
    const group = await newGroup(owner, [member])
    const sent = await commit(owner, (await upload(owner, `t-${randomUUID()}`, PPTX, 300)).key, randomUUID(), group, owner, 'deck.pptx')
    const topic = await topicIn(group)
    const before = await itemCount(group)
    const shared = await share(owner, sent.file_item_id!, randomUUID(), topic, owner)
    expect(shared).toMatchObject({ chat_id: topic, file_item_id: sent.file_item_id, file_version: 1 })
    expect(await itemCount(group)).toBe(before)
  })

  it('另一个会话的文件(发送者读得到):这里的「附件」里一个指向同一份字节的新文件;读不到的拒;同一个会话里的文本文件就是它本身', async () => {
    const source = await newGroup(owner, [member])
    const target = await newGroup(member, [owner])
    const sent = await commit(owner, (await upload(owner, `x-${randomUUID()}`, 'application/pdf', 400)).key, randomUUID(), source, owner, 'report.pdf')
    const shared = await share(member, sent.file_item_id!, randomUUID(), target, member)
    expect(shared.chat_id).toBe(target)
    expect(shared.file_item_id).not.toBe(sent.file_item_id)
    expect(await item(shared.file_item_id!)).toMatchObject({ chat_id: target, blob_id: (await item(sent.file_item_id!)).blob_id, parent_id: await attachmentsFolder(target), read_only: false })

    const stranger = await newGroup(outsider, [])
    await asUser(outsider)
    expect(await fails(SHARE, [sent.file_item_id, randomUUID(), stranger, outsider, []])).toMatch(/hint: workspace_item_not_found/)
    await asOwner()
    const text = await document(source, 'hi')
    // A text document is its live text: in its own chat the message is about the document itself, nothing is copied.
    expect(await share(owner, text, randomUUID(), source, owner)).toMatchObject({ file_item_id: text, file_version: 1 })
  })
})

describe('只读(read_only:文件生成时定,之后不变)', () => {
  it('attachment_commit 带 p_read_only:「附件」里的新文件是只读的;同样的字节不带只读再发 ⇒ 另一个可写的文件;带只读再发 ⇒ 又一个只读文件(每次发送一个文件,字节共用)', async () => {
    const group = await newGroup(owner, [member])
    const content = `ro-${randomUUID()}`
    const locked = await commit(owner, (await upload(owner, content, PPTX, 100)).key, randomUUID(), group, owner, 'deck.pptx', { readOnly: true })
    expect(await item(locked.file_item_id!)).toMatchObject({ read_only: true, parent_id: await attachmentsFolder(group) })
    const open = await commit(owner, (await upload(owner, content, PPTX, 100)).key, randomUUID(), group, owner, 'deck.pptx')
    expect(open.file_item_id).not.toBe(locked.file_item_id)
    expect(await item(open.file_item_id!)).toMatchObject({ read_only: false, blob_id: (await item(locked.file_item_id!)).blob_id })
    // Every send is a file of its own (the bytes are shared).
    const again = await commit(owner, (await upload(owner, content, PPTX, 100)).key, randomUUID(), group, owner, 'deck.pptx', { readOnly: true })
    expect(again.file_item_id).not.toBe(locked.file_item_id)
    expect(await item(again.file_item_id!)).toMatchObject({ read_only: true, blob_id: (await item(locked.file_item_id!)).blob_id })
  })

  it('attachment_place 带 p_read_only:只读的新文件;悄悄话不能只读', async () => {
    const group = await newGroup(owner, [member])
    const up = await upload(owner, `place-${randomUUID()}`, PPTX, 100)
    await asUser(owner)
    const { rows: [placed] } = await database.query<{ item_id: string; item_version: number }>(
      'SELECT * FROM chat.attachment_place($1,$2,$3,$4,$5,false,true)', [up.key, group, owner, 'deck.pptx', randomUUID()])
    const whisper = await upload(owner, `w-${randomUUID()}`, PPTX, 100)
    expect(await fails('SELECT * FROM chat.attachment_place($1,$2,$3,$4,$5,true,true)', [whisper.key, group, owner, 'w.pptx', randomUUID()])).toMatch(/hint: file_place_invalid/)
    await asOwner()
    expect(placed!.item_version).toBe(1)
    expect(await item(placed!.item_id)).toMatchObject({ read_only: true, blob_id: up.blob })
  })

  it('只读文件拒绝新内容(attachment_commit 带 p_item_id、attachment_place 带 p_item_id 都拒,file_read_only),什么都不留;对照:可写的照收', async () => {
    const group = await newGroup(owner, [member])
    const locked = await commit(owner, (await upload(owner, `l-${randomUUID()}`, PPTX, 100)).key, randomUUID(), group, owner, 'deck.pptx', { readOnly: true })
    const before = await item(locked.file_item_id!)
    const up = await upload(owner, `n-${randomUUID()}`, PPTX, 200)
    await asUser(owner)
    expect(await fails(COMMIT_CONTENT, [up.key, randomUUID(), group, owner, 'x', [], locked.file_item_id, before.updated_at])).toMatch(/hint: file_read_only \|/)
    expect(await fails('SELECT * FROM chat.attachment_place($1,$2,$3,$4,$5,false,false,$6,NULL,$7::timestamptz)',
      [up.key, group, owner, 'x', randomUUID(), locked.file_item_id, before.updated_at])).toMatch(/hint: file_read_only \|/)
    await asOwner()
    expect(await consumed(up.key)).toBeNull()
    expect(await item(locked.file_item_id!)).toEqual(before)

    const open = await commit(owner, (await upload(owner, `o-${randomUUID()}`, PPTX, 100)).key, randomUUID(), group, owner, 'open.pptx')
    const next = await newContent(owner, up.key, randomUUID(), group, owner, open.file_item_id!, (await item(open.file_item_id!)).updated_at)
    expect(next).toMatchObject({ file_item_id: open.file_item_id, content: envelope('open.pptx', PPTX, 200) })
  })

  it('attachment_commit 带 p_item_id 又带 p_read_only:拒(只读在文件生成时定),什么都不留', async () => {
    const group = await newGroup(owner, [member])
    const sent = await commit(owner, (await upload(owner, `a-${randomUUID()}`, PPTX, 100)).key, randomUUID(), group, owner, 'deck.pptx')
    const before = await item(sent.file_item_id!)
    const up = await upload(owner, `b-${randomUUID()}`, PPTX, 200)
    await asUser(owner)
    expect(await fails('SELECT * FROM chat.attachment_commit($1,$2,$3,$4,$5,$6,NULL,NULL,false,false,NULL,NULL,$7,p_expected_updated_at=>$8::timestamptz,p_read_only=>true)',
      [up.key, randomUUID(), group, owner, 'x', [], sent.file_item_id, before.updated_at])).toMatch(/hint: file_place_invalid/)
    await asOwner()
    expect(await consumed(up.key)).toBeNull()
    expect(await item(sent.file_item_id!)).toEqual(before)
  })

  it('同一个会话里按只读发一个可写文件:「附件」里一个只读副本(同一份字节),消息关于副本;原文件不变、仍可写', async () => {
    const group = await newGroup(owner, [member])
    const sent = await commit(owner, (await upload(owner, `s-${randomUUID()}`, PPTX, 100)).key, randomUUID(), group, owner, 'deck.pptx')
    const original = await item(sent.file_item_id!)
    const id = randomUUID()
    const shared = await share(member, sent.file_item_id!, id, group, member, { readOnly: true })
    expect(shared.file_item_id).not.toBe(sent.file_item_id)
    const copy = await item(shared.file_item_id!)
    expect(copy).toMatchObject({ chat_id: group, read_only: true, blob_id: original.blob_id,
      parent_id: await attachmentsFolder(group), source_message_ids: [id] })
    // The copy sits beside the original in the same folder, so it takes a name of its own in the series (deck (2).pptx).
    expect(shared).toMatchObject({ id, chat_id: group, file_version: 1, content: envelope(copy.filename, PPTX, 100) })
    expect(await item(sent.file_item_id!)).toEqual(original)
    // Still writable: new content lands on the original.
    const next = await upload(owner, `s2-${randomUUID()}`, PPTX, 300)
    await newContent(owner, next.key, randomUUID(), group, owner, sent.file_item_id!, original.updated_at)
    expect(await item(sent.file_item_id!)).toMatchObject({ read_only: false, blob_id: next.blob })
    expect((await item(shared.file_item_id!)).blob_id, 'the copy keeps its own content').toBe(original.blob_id)
  })

  it('同一个会话里发一个只读文件(选不选只读都一样):消息就是关于它本身', async () => {
    const group = await newGroup(owner, [member])
    const locked = await commit(owner, (await upload(owner, `r-${randomUUID()}`, PPTX, 100)).key, randomUUID(), group, owner, 'deck.pptx', { readOnly: true })
    const before = await itemCount(group)
    expect(await share(member, locked.file_item_id!, randomUUID(), group, member, { readOnly: true })).toMatchObject({ file_item_id: locked.file_item_id })
    expect(await share(member, locked.file_item_id!, randomUUID(), group, member)).toMatchObject({ file_item_id: locked.file_item_id })
    expect(await itemCount(group)).toBe(before)
  })

  it('发到别的会话(attachment_share、attachment_forward):只读的文件到那里是只读的新文件(同一份字节),可写的是可写的', async () => {
    const source = await newGroup(owner, [member])
    const target = await newGroup(member, [owner])
    const locked = await commit(owner, (await upload(owner, `cr-${randomUUID()}`, 'application/pdf', 400)).key, randomUUID(), source, owner, 'locked.pdf', { readOnly: true })
    const open = await commit(owner, (await upload(owner, `cw-${randomUUID()}`, 'application/pdf', 500)).key, randomUUID(), source, owner, 'open.pdf')
    for (const [sent, readOnly] of [[locked, true], [open, false]] as const) {
      const blob = (await item(sent.file_item_id!)).blob_id
      const shared = await share(member, sent.file_item_id!, randomUUID(), target, member)
      const forwarded = await forward(member, sent.id, randomUUID(), target)
      for (const message of [shared, forwarded]) {
        expect(message.file_item_id).not.toBe(sent.file_item_id)
        expect(await item(message.file_item_id!), `${readOnly}`).toMatchObject({ chat_id: target, read_only: readOnly, blob_id: blob, parent_id: await attachmentsFolder(target) })
      }
    }
    // A writable file sent elsewhere as read-only: a read-only file there.
    const chosen = await share(member, open.file_item_id!, randomUUID(), target, member, { readOnly: true })
    expect(await item(chosen.file_item_id!)).toMatchObject({ chat_id: target, read_only: true })
  })

  it('分享、转发时调用方给这条消息绑的批注(message_annotations_bind)留在消息上;同一次分享重放不冲突;没绑 ⇒ 没有批注', async () => {
    const source = await newGroup(owner, [member])
    const target = await newGroup(member, [owner])
    const sent = await commit(owner, (await upload(owner, `an-${randomUUID()}`, 'image/png', 300)).key, randomUUID(), source, owner, 'shot.png')
    const notes = [{ number: 1, target: 'Feedback #7', comment: '', promptText: 'Sent from the feedback form.' }]
    const annotated = async (sql: string, values: unknown[]) => {
      await asUser(member)
      await database.query('SELECT chat.message_annotations_bind($1,$2)', [values[1], JSON.stringify(notes)])
      const { rows } = await database.query<Message & { annotations: unknown }>(sql, values)
      await asOwner()
      return rows[0]!
    }
    // A server-side caller binds the comments, then shares in the same transaction (as a feedback intake does).
    const shareId = randomUUID()
    expect((await annotated(SHARE, [sent.file_item_id, shareId, target, member, []])).annotations).toEqual(notes)
    // The same share again, the same comments bound: the same message, no idempotency conflict.
    expect(await annotated(SHARE, [sent.file_item_id, shareId, target, member, []])).toMatchObject({ id: shareId, annotations: notes })
    const forwardId = randomUUID()
    expect((await annotated(FORWARD, [sent.id, forwardId, target, member])).annotations).toEqual(notes)
    // Control: nothing bound, no comments.
    await asUser(member)
    const { rows: [plain] } = await database.query<{ annotations: unknown }>(SHARE, [sent.file_item_id, randomUUID(), target, member, []])
    await asOwner()
    expect(plain!.annotations).toBeNull()
  })


  it('文本文件发到别的会话:没给正文 ⇒ 要正文(attachment_snapshot_text_needed,DETAIL 是这个文件);给了 ⇒ 那里一个新文档,就是这段正文,read_only 和它一样', async () => {
    const source = await newGroup(owner, [member])
    const target = await newGroup(member, [owner])
    for (const readOnly of [false, true]) {
      const text = `# 周报 ${randomUUID()}`
      const doc = await document(source, text, readOnly)
      await asUser(member)
      expect(await fails(SHARE, [doc, randomUUID(), target, member, []])).toMatch(new RegExp(`hint: attachment_snapshot_text_needed .*detail: ${doc}$`))
      await asOwner()
      const shared = await share(member, doc, randomUUID(), target, member, { text })
      expect(await item(shared.file_item_id!)).toMatchObject({ chat_id: target, kind: 'document', inline_text: text, read_only: readOnly, parent_id: await attachmentsFolder(target) })
      // A text given over the limit is refused for size, naming the limit, as any too-large file (20261219184000).
      const { rows: [limit] } = await database.query<{ n: number }>('SELECT chat.workspace_text_max_bytes() AS n')
      await asUser(member)
      expect(await fails(SHARE_WITH, [doc, randomUUID(), target, member, [], 'x'.repeat(Number(limit!.n) + 1), false]))
        .toMatch(new RegExp(`hint: file_transfer_too_large .*detail: ${limit!.n}$`))
      await asOwner()

      // Forwarding a message about the document: the same round trip.
      const about = await share(owner, doc, randomUUID(), source, owner)
      expect(about.file_item_id).toBe(doc)
      await asUser(member)
      expect(await fails(FORWARD, [about.id, randomUUID(), target, member])).toMatch(new RegExp(`hint: attachment_snapshot_text_needed .*detail: ${doc}$`))
      await asOwner()
      const forwarded = await forward(member, about.id, randomUUID(), target, text)
      expect(forwarded.file_item_id).not.toBe(doc)
      expect(await item(forwarded.file_item_id!)).toMatchObject({ chat_id: target, kind: 'document', inline_text: text, read_only: readOnly })
      expect((await item(doc)).inline_text, 'the source is unchanged').toBe(text)
    }
  })
})

describe('新内容(chat.attachment_commit 带 p_item_id)', () => {
  it('上传成为那个文件的内容,消息关于它;同一个文件、不建条目;同一条消息重试回同一条', async () => {
    const group = await newGroup(owner, [member, agent])
    const sent = await commit(owner, (await upload(owner, `a-${randomUUID()}`, PPTX, 100)).key, randomUUID(), group, owner, 'deck.pptx')
    const before = await itemCount(group)
    const stamp = (await item(sent.file_item_id!)).updated_at
    const up = await upload(owner, `b-${randomUUID()}`, PPTX, 222)
    const id = randomUUID()
    const changed = await newContent(owner, up.key, id, group, agent, sent.file_item_id!, stamp)
    expect(changed).toMatchObject({ id, sender_user_id: agent, file_item_id: sent.file_item_id, file_version: 1, content: envelope('deck.pptx', PPTX, 222) })
    const after = await item(sent.file_item_id!)
    expect(after).toMatchObject({ version: 1, blob_id: up.blob })
    expect(after.updated_at).not.toBe(stamp)
    expect(await itemCount(group)).toBe(before)
    expect(await consumed(up.key)).toBe(id)
    expect(await newContent(owner, up.key, id, group, agent, sent.file_item_id!, stamp)).toMatchObject({ id, file_version: 1 })
    expect((await item(sent.file_item_id!)).updated_at, '重试不再改').toBe(after.updated_at)
  })

  it('字节和它现在的一样:不变,消息关于它', async () => {
    const group = await newGroup(owner, [member])
    const content = `same-${randomUUID()}`
    const sent = await commit(owner, (await upload(owner, content, PPTX, 100)).key, randomUUID(), group, owner, 'deck.pptx')
    const before = await item(sent.file_item_id!)
    const again = await newContent(owner, (await upload(owner, content, PPTX, 100)).key, randomUUID(), group, owner, sent.file_item_id!, before.updated_at)
    expect(again).toMatchObject({ file_item_id: sent.file_item_id, file_version: 1 })
    expect(await item(sent.file_item_id!)).toEqual(before)
  })

  it('拒,什么都不留:读到以后有人改过、什么都没说、文件在别的会话、悄悄话;对照:说出现在的 updated_at 就成', async () => {
    const group = await newGroup(owner, [member])
    const other = await newGroup(owner, [member])
    const sent = await commit(owner, (await upload(owner, `a-${randomUUID()}`, PPTX, 100)).key, randomUUID(), group, owner, 'deck.pptx')
    const read = (await item(sent.file_item_id!)).updated_at
    await newContent(member, (await upload(member, `m-${randomUUID()}`, PPTX, 150)).key, randomUUID(), group, member, sent.file_item_id!, read)
    const now = await item(sent.file_item_id!)
    const mine = await upload(owner, `o-${randomUUID()}`, PPTX, 160)
    await asUser(owner)
    expect(await fails(COMMIT_CONTENT, [mine.key, randomUUID(), group, owner, 'x', [], sent.file_item_id, read])).toMatch(/hint: workspace_version_conflict/)
    expect(await fails(COMMIT_CONTENT, [mine.key, randomUUID(), group, owner, 'x', [], sent.file_item_id, null])).toMatch(/names no updated_at \| hint: workspace_version_conflict/)
    expect(await fails(COMMIT_CONTENT, [mine.key, randomUUID(), other, owner, 'x', [], sent.file_item_id, now.updated_at])).toMatch(/hint: message_file_not_here/)
    expect(await fails('SELECT * FROM chat.attachment_commit($1,$2,$3,$4,$5,$6,NULL,NULL,false,true,NULL,NULL,$7,p_expected_updated_at=>$8::timestamptz)',
      [mine.key, randomUUID(), group, owner, 'x', [member], sent.file_item_id, now.updated_at])).toMatch(/hint: file_place_invalid/)
    await asOwner()
    expect(await consumed(mine.key)).toBeNull()
    expect(await item(sent.file_item_id!)).toEqual(now)
    expect(await newContent(owner, mine.key, randomUUID(), group, owner, sent.file_item_id!, now.updated_at)).toMatchObject({ file_version: 1, content: envelope('deck.pptx', PPTX, 160) })
    expect((await item(sent.file_item_id!)).blob_id).toBe(mine.blob)
  })

  it('@@@legacy-shim:只说了 expected_version(老客户端)⇒ 不加锁,照收(哪怕那个数对不上)', async () => {
    const group = await newGroup(owner, [member])
    const sent = await commit(owner, (await upload(owner, `a-${randomUUID()}`, PPTX, 100)).key, randomUUID(), group, owner, 'deck.pptx')
    await newContent(member, (await upload(member, `m-${randomUUID()}`, PPTX, 150)).key, randomUUID(), group, member, sent.file_item_id!, (await item(sent.file_item_id!)).updated_at)
    const legacy = await upload(owner, `l-${randomUUID()}`, PPTX, 170)
    await asUser(owner)
    const { rows: [applied] } = await database.query<Message>(COMMIT_LEGACY, [legacy.key, randomUUID(), group, owner, 'x', [], sent.file_item_id, 7])
    await asOwner()
    expect(applied).toMatchObject({ file_item_id: sent.file_item_id, file_version: 1, content: envelope('deck.pptx', PPTX, 170) })
    expect(await item(sent.file_item_id!)).toMatchObject({ version: 1, blob_id: legacy.blob })
  })

  it('不带 p_item_id:和原来一样在「附件」里建条目', async () => {
    const group = await newGroup(owner, [member])
    const sent = await commit(owner, (await upload(owner, `p-${randomUUID()}`)).key, randomUUID(), group, owner, 'shot.png')
    expect(await inAttachments(group)).toEqual(['shot.png'])
    expect(sent.file_version).toBe(1)
  })
})

describe('转发进放着这个文件的会话', () => {
  it('同一个群(改过名的也一样):就是原来那个文件,不另建;转去别的群照旧建自己的条目', async () => {
    const group = await newGroup(owner, [member])
    const target = await newGroup(member, [owner])
    const sent = await commit(owner, (await upload(owner, `f-${randomUUID()}`, PPTX, 100)).key, randomUUID(), group, owner, 'deck.pptx')
    // 名字和信封里的不是同一系列了(原来的同会话转发会因此在「附件」里另建一个)。
    await asOwner()
    await database.query(`UPDATE chat.workspace_items SET filename = 'renamed.pptx' WHERE id = $1`, [sent.file_item_id])
    const before = await itemCount(group)
    const inside = await forward(member, sent.id, randomUUID(), group)
    const outside = await forward(member, sent.id, randomUUID(), target)
    expect(inside).toMatchObject({ chat_id: group, file_item_id: sent.file_item_id, file_version: 1, forwarded_from_message_id: sent.id })
    expect(await itemCount(group)).toBe(before)
    expect(outside.file_item_id).not.toBe(sent.file_item_id)
    expect((await item(outside.file_item_id!)).chat_id).toBe(target)
  })
})

describe('file_version(@@@legacy-shim)', () => {
  it('有文件的消息是 1,别的是 NULL;发出以后谁都改不了它', async () => {
    const group = await newGroup(owner, [member])
    const sent = await commit(owner, (await upload(owner, `fv-${randomUUID()}`, PPTX, 100)).key, randomUUID(), group, owner, 'deck.pptx')
    await asUser(owner)
    const plain = (await database.query<Message>(SEND, [randomUUID(), group, owner, [], 'plain words', 'text', null, null])).rows[0]!
    await asOwner()
    expect(sent.file_version).toBe(1)
    expect(plain).toMatchObject({ file_item_id: null, file_version: null })
    for (const id of [sent.id, plain.id]) {
      expect(await fails('UPDATE chat.messages SET file_version = 2 WHERE id = $1', [id])).toMatch(/message_file_fixed|messages_file_version_legacy/)
    }
    expect((await database.query<{ file_version: number | null }>('SELECT file_version FROM chat.messages WHERE id = $1', [sent.id])).rows[0]!.file_version).toBe(1)
  })
})

describe('历史与搜索带上条目', () => {
  it('message_history_as / message_search_as 回 file_item_id、file_version;普通消息两列为空', async () => {
    const group = await newGroup(owner, [member, agent])
    const sent = await commit(owner, (await upload(owner, `h-${randomUUID()}`, PPTX, 100)).key, randomUUID(), group, owner, 'deck.pptx')
    await asUser(owner)
    await database.query(SEND, [randomUUID(), group, owner, [], 'plain words', 'text', null, null])
    const history = (await database.query<{ id: string; file_item_id: string | null; file_version: number | null }>('SELECT * FROM chat.message_history_as($1,$2)', [group, agent])).rows
    const found = (await database.query<{ id: string; file_item_id: string | null; file_version: number | null }>('SELECT * FROM chat.message_search_as($1,$2,$3)', [group, 'deck', agent])).rows
    await asOwner()
    expect(history.find((r) => r.id === sent.id)).toMatchObject({ file_item_id: sent.file_item_id, file_version: 1 })
    expect(history.find((r) => r.id !== sent.id)).toMatchObject({ file_item_id: null, file_version: null })
    expect(found).toEqual([expect.objectContaining({ id: sent.id, file_item_id: sent.file_item_id, file_version: 1 })])
  })
})

describe('执行权', () => {
  it('attachment_share 和放条目的 definer 给 authenticated、不给 anon;重建的 attachment_commit / attachment_place / attachment_place_forward 照旧给 authenticated;放文件的内部函数(folder_file_put、upload_place、attachment_copy_put、file_type_for)谁都不给;attachment_item_typed、attachment_document_for 没了;share 不再收版本', async () => {
    await asOwner()
    const { rows } = await database.query<{ name: string; fn: string; anon: boolean; auth: boolean }>(`
      SELECT p.proname AS name, p.oid::regprocedure::text AS fn, has_function_privilege('anon', p.oid, 'EXECUTE') AS anon, has_function_privilege('authenticated', p.oid, 'EXECUTE') AS auth
        FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
       WHERE n.nspname = 'chat' AND p.proname IN ('attachment_document_snapshot','attachment_share','attachment_place_share','attachment_place','attachment_commit','attachment_place_forward','upload_place','folder_file_put','attachment_copy_put','file_type_for','attachment_item_typed','attachment_document_for','message_history_as','message_search_as')
       ORDER BY 1, 2`)
    expect([...new Set(rows.map((row) => row.name))]).toEqual(['attachment_commit', 'attachment_copy_put', 'attachment_place', 'attachment_place_forward',
      'attachment_place_share', 'attachment_share', 'file_type_for', 'folder_file_put', 'message_history_as', 'message_search_as', 'upload_place'])
    expect(rows.filter((row) => /(attachment_(share|place_share|copy_put|place|commit)|upload_place|folder_file_put|file_type_for)\(/.test(row.fn)).map((row) => row.fn)).toEqual([
      'chat.attachment_commit(text,text,text,text,text,text[],text,text,boolean,boolean,text,text,uuid,integer,uuid,integer,jsonb,timestamp with time zone,boolean,boolean)',
      'chat.attachment_copy_put(text,text,text,text,uuid,text,text,boolean)',
      'chat.attachment_place(text,text,text,text,text,boolean,boolean,uuid,integer,timestamp with time zone)',
      'chat.attachment_place_share(uuid,text,text,text,text,boolean)',
      'chat.attachment_share(uuid,text,text,text,text[],text,text,boolean,text,text,text,boolean,uuid,integer,boolean)',
      'chat.file_type_for(text,text,text)',
      'chat.folder_file_put(text,text,text,text,uuid,text,text,text[],boolean,jsonb)',
      'chat.upload_place(text,text,text,text,text,text[],boolean,boolean)',
    ])
    for (const row of rows) {
      expect(row, row.fn).toMatchObject(/attachment_copy_put|upload_place|folder_file_put|file_type_for/.test(row.name) ? { anon: false, auth: false } : { anon: false, auth: true })
    }
  })
})

describe('一处放文件(chat.folder_file_put)', () => {
  it('上传随消息发、别处的文件分享过来:放出来的是同样的一行;同一条消息重试回同一份拷贝,文本文件也一样(之前重试会再建一份、再撞上第一次发送)', async () => {
    const source = await newGroup(owner, [member])
    const target = await newGroup(member, [owner])
    const content = `deck-${randomUUID()}`
    const kept = await commit(owner, (await upload(owner, content, PPTX, 100)).key, randomUUID(), source, owner, 'deck.pptx')
    const sent = await commit(member, (await upload(member, content, PPTX, 100)).key, randomUUID(), target, member, 'deck.pptx')
    const messageId = randomUUID()
    const shared = await share(member, kept.file_item_id!, messageId, target, member)
    // Each uploader's bytes are a blob of their own: the copy keeps its source's, everything else is the same row.
    const columns = ({ kind, parent_id, size_bytes, content_type, created_by, read_only, version }: Item) =>
      ({ kind, parent_id, size_bytes, content_type, created_by, read_only, version })
    expect(shared.file_item_id).not.toBe(sent.file_item_id)
    expect(columns(await item(shared.file_item_id!))).toEqual(columns(await item(sent.file_item_id!)))
    expect(await item(shared.file_item_id!)).toMatchObject({ chat_id: target, parent_id: await attachmentsFolder(target),
      source_message_ids: [messageId], blob_id: (await item(kept.file_item_id!)).blob_id })

    const files = await itemCount(target)
    expect((await share(member, kept.file_item_id!, messageId, target, member)).file_item_id).toBe(shared.file_item_id)
    expect(await itemCount(target)).toBe(files)

    const text = `# 周报 ${randomUUID()}`
    const doc = await document(source, text)
    const docMessage = randomUUID()
    const first = await share(member, doc, docMessage, target, member, { text })
    const again = await share(member, doc, docMessage, target, member, { text })
    expect(again).toMatchObject({ id: first.id, file_item_id: first.file_item_id })
    expect((await inAttachments(target)).sort()).toEqual(['deck (2).pptx', 'deck.pptx', '周报.md'].sort())
  })

  it('DM 里两人已不是好友:分享、转发都拒(dm_friendship_required),和以前同一处、同一个报错;是好友的群照常', async () => {
    const source = await newGroup(owner, [member])
    const dm = await chatOf('dm', [owner, member])
    const kept = await commit(owner, (await upload(owner, `dm-${randomUUID()}`, PPTX, 100)).key, randomUUID(), source, owner, 'deck.pptx')
    await asUser(owner)
    expect(await fails(SHARE, [kept.file_item_id, randomUUID(), dm, owner, []])).toMatch(/hint: dm_friendship_required/)
    expect(await fails(FORWARD, [kept.id, randomUUID(), dm, owner])).toMatch(/hint: dm_friendship_required/)
    await asOwner()
    const target = await newGroup(owner, [member])
    expect((await share(owner, kept.file_item_id!, randomUUID(), target, owner)).file_item_id).not.toBe(kept.file_item_id)
  })

  it('一行的检查都在这一处:没登录、替别人放、不在会话里、空名字、字节和正文都给或都不给,全拒', async () => {
    const group = await newGroup(owner, [member])
    const { blob } = await upload(owner, `x-${randomUUID()}`)
    const PUT = "SELECT chat.folder_file_put($1,$2,'/',$3,$4,NULL,$5,NULL,false,NULL)"
    await asOwner()
    await database.query("SELECT set_config('request.jwt.claims', '', true)")
    expect(await fails(PUT, [group, owner, 'a.png', blob, null])).toMatch(/Not authenticated/)
    await database.query("SELECT set_config('request.jwt.claims', $1, true)", [JSON.stringify({ sub: member, role: 'authenticated' })])
    expect(await fails(PUT, [group, owner, 'a.png', blob, null])).toMatch(/Not allowed to act as/)
    await database.query("SELECT set_config('request.jwt.claims', $1, true)", [JSON.stringify({ sub: outsider, role: 'authenticated' })])
    expect(await fails(PUT, [group, outsider, 'a.png', blob, null])).toMatch(/hint: workspace_not_member/)
    await database.query("SELECT set_config('request.jwt.claims', $1, true)", [JSON.stringify({ sub: owner, role: 'authenticated' })])
    expect(await fails(PUT, [group, owner, '  ', blob, null])).toMatch(/hint: file_place_invalid/)
    expect(await fails(PUT, [group, owner, 'a.md', blob, '# a'])).toMatch(/one of the three/)
    expect(await fails(PUT, [group, owner, 'a.md', null, null])).toMatch(/one of the three/)
    const { rows: [put] } = await database.query<{ id: string }>(`${PUT} AS id`, [group, owner, 'a.png', blob, null])
    expect(await item(put!.id)).toMatchObject({ chat_id: group, kind: 'file', blob_id: blob, created_by: owner, filename: 'a.png', content_type: 'image/png' })
  })
})
