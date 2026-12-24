import { createFixtureGroup } from '../../support/groupFixture'
import { createHash, randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'

/**
 * 只放进群文件夹的字节(迁移 *_attachment_place_in_folder;gugu#7290 gugu-3 的前置):App 写文件改走新链 —— 上传登记成 blob 以后,
 * chat.file_place_as 在某个文件夹里建一个文件(条目直接指 blob,没有 pointer),chat.file_replace_as 把一个文件换成这份字节
 * (一个文件只有一份内容,20261203000000:换了就没有旧的;写者报它读到时的 updated_at,之后被改过就拒)。
 * 都不发消息、不进「附件」;同一次上传重试回同一个条目;别人的、发过消息的、放到别处的上传都拒。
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
  [id, `${id}@one-upload-place.invalid`])
  await database.query(`INSERT INTO identity.users (id, type, display_name) VALUES ($1,'human',$2)
    ON CONFLICT (id) DO UPDATE SET display_name = EXCLUDED.display_name`, [id, name])
  await database.query(`INSERT INTO identity.gugu_devices (device_id,user_id,label,hostname,platform)
    VALUES ($1,$2,'one-upload-place fixture','fixture','darwin')`, [`dev-${id}`, id])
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
    id, 'File place in folder', creator, JSON.stringify(initial.map((user_id) => ({ user_id, role: 'member' }))),
  ])
  await asOwner()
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
type Item = { id: string; chat_id: string; parent_id: string | null; filename: string; kind: string; blob_id: string | null; pointer: string | null; created_by: string; source_message_ids: string[]; version: number; size_bytes: string; content_type: string }
async function item(id: string): Promise<Item> {
  await asOwner()
  return (await database.query<Item>('SELECT id, chat_id, parent_id, filename, kind, blob_id, chat.file_blob_pointer(blob_id) AS pointer, created_by, source_message_ids, version, size_bytes, content_type FROM chat.workspace_items WHERE id = $1', [id])).rows[0]!
}
type Placed = { id: string; chat_id: string; parent_id: string | null; filename: string; pointer: string | null; version: number; created_by: string; source_message_ids: string[]; path: string; size_bytes: string; content_type: string }
const REPLACE = 'SELECT * FROM chat.file_replace_as($1,$2,$3,$4,$5)'
/** `expected`: the updated_at the writer read the file at (ISO text), or `{ version }` (@@@legacy-shim: no lock). */
async function replace(caller: string, key: string, itemId: string, expected: string | { version: number } | null, as: string | null = null) {
  await asUser(caller)
  const [version, at] = expected !== null && typeof expected === 'object' && 'version' in expected ? [expected.version, null] : [null, expected]
  const { rows } = await database.query<{ id: string; version: number; pointer: string | null; pruned_pointers: string[]; parent_id: string | null; system_role: string | null; path: string; updated_by: string | null }>(REPLACE, [key, itemId, as ?? caller, version, at])
  await asOwner()
  return rows[0]!
}
/** The stamp a writer names, as the database spells it (a JS Date would drop its microseconds). */
async function stamp(itemId: string): Promise<string> {
  await asOwner()
  return (await database.query<{ at: string }>("SELECT to_json(updated_at)#>>'{}' AS at FROM chat.workspace_items WHERE id = $1", [itemId])).rows[0]!.at
}

beforeAll(async () => {
  const url = new URL(process.env.GUGU_INTEGRATION_DATABASE_URL ?? process.env.GUGU_DATABASE_URL ?? '')
  if (!['postgres:', 'postgresql:'].includes(url.protocol) || !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) {
    throw new Error('oneUploadPlace.test requires a loopback PostgreSQL database')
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

/**
 * One placement for an upload (20261219180000): placed alone (chat.file_place_as) or sent with a message
 * (chat.attachment_commit), an upload becomes the same folder file, by the same rules (chat.upload_place).
 */
const COMMIT_NAMED = `SELECT * FROM chat.attachment_commit(p_staging_key => $1, p_message_id => $2, p_chat_id => $3, p_sender_user_id => $4,
  p_file_name => $5, p_to_user_ids => $8, p_is_whisper => $6, p_read_only => $7)`
async function send(caller: string, key: string, chatId: string, name: string, opts: { as?: string; whisper?: boolean; readOnly?: boolean; message?: string; to?: string[] } = {}) {
  await asUser(caller)
  const { rows } = await database.query<{ id: string; content: string; file_item_id: string | null; file_blob_id: string | null }>(COMMIT_NAMED,
    [key, opts.message ?? randomUUID(), chatId, opts.as ?? caller, name, opts.whisper ?? false, opts.readOnly ?? false, opts.to ?? []])
  await asOwner()
  return rows[0]!
}
const PLACE_RO = 'SELECT * FROM chat.file_place_as($1,$2,$3,$4,$5,$6,$7)'
async function placeAs(caller: string, key: string, chatId: string, name: string, opts: { as?: string; readOnly?: boolean; sources?: string[] } = {}) {
  await asUser(caller)
  const { rows } = await database.query<Placed>(PLACE_RO, [key, chatId, opts.as ?? caller, name, '附件', opts.sources ?? null, opts.readOnly ?? false])
  await asOwner()
  return rows[0]!
}
/** A folder file as a row, without what is its own (its id, where it is, when it was made). */
async function fileRow(id: string): Promise<Record<string, unknown>> {
  await asOwner()
  const { rows } = await database.query<{ row: Record<string, unknown> }>(
    `SELECT to_jsonb(w) - 'id' - 'chat_id' - 'parent_id' - 'created_at' - 'updated_at' - 'name_key' AS row FROM chat.workspace_items w WHERE w.id = $1`, [id])
  return rows[0]!.row
}
async function attachmentsFolder(chatId: string): Promise<string> {
  await asOwner()
  return (await database.query<{ id: string }>("SELECT id FROM chat.workspace_items WHERE chat_id = $1 AND system_role = 'attachments'", [chatId])).rows[0]!.id
}
async function dm(a: string, b: string): Promise<string> {
  await asOwner()
  const id = randomUUID()
  await database.query("INSERT INTO chat.chats (id, kind, name, creator_user_id) VALUES ($1,'dm',NULL,$2)", [id, a])
  await database.query("INSERT INTO chat.chat_members (chat_id, user_id, role) VALUES ($1,$2,'member'),($1,$3,'member')", [id, a, b])
  return id
}

describe('one placement: an upload placed alone or sent with a message becomes the same file', () => {
  for (const [label, type, name, readOnly, byAgent] of [
    ['a document', 'application/pdf', 'report.pdf', false, false],
    ['a picture', 'image/png', 'shot.png', false, false],
    ['a generic type named by its file', 'application/octet-stream', 'clip.mp4', false, false],
    ['read-only', PPTX, 'deck.pptx', true, false],
    ['written by an agent for its owner', 'application/pdf', 'notes.pdf', false, true],
  ] as const) {
    it(`${label}: every column the same, in each chat's 附件`, async () => {
      const members = byAgent ? [member, agent] : [member]
      const alone = await newGroup(owner, members)
      const withMessage = await newGroup(owner, members)
      const bytes = `same-${randomUUID()}`
      const writer = byAgent ? agent : owner
      const a = await upload(owner, bytes, type, 4321)
      const b = await upload(owner, bytes, type, 4321)
      const message = randomUUID()
      const placed = await placeAs(owner, a.key, alone, name, { as: writer, readOnly, sources: [message] })
      const sent = await send(owner, b.key, withMessage, name, { as: writer, readOnly, message })
      expect(sent.file_item_id).not.toBeNull()
      expect(await fileRow(placed.id)).toEqual(await fileRow(sent.file_item_id!))
      expect(await fileRow(placed.id)).toMatchObject({ filename: name, created_by: writer, read_only: readOnly, source_message_ids: [message], blob_id: a.blob })
      expect((await item(placed.id)).parent_id).toBe(await attachmentsFolder(alone))
      expect((await item(sent.file_item_id!)).parent_id).toBe(await attachmentsFolder(withMessage))
    })
  }

  it('an upload is used once: placed, it cannot be sent; sent, it cannot be placed; each retry answers what it made', async () => {
    const group = await newGroup(owner, [member])
    const a = await upload(member, `a-${randomUUID()}`, 'application/pdf')
    const placed = await placeAs(member, a.key, group, 'a.pdf')
    expect((await placeAs(member, a.key, group, 'a.pdf')).id).toBe(placed.id)
    await asUser(member)
    expect(await fails(COMMIT_NAMED, [a.key, randomUUID(), group, member, 'a.pdf', false, false, []])).toMatch(/hint: attachment_upload_used/)
    await asOwner()
    expect((await database.query('SELECT 1 FROM chat.workspace_items WHERE chat_id = $1 AND kind = $2', [group, 'file'])).rowCount).toBe(1)

    const b = await upload(member, `b-${randomUUID()}`, 'application/pdf')
    const message = randomUUID()
    const sent = await send(member, b.key, group, 'b.pdf', { message })
    expect((await send(member, b.key, group, 'b.pdf', { message })).file_item_id).toBe(sent.file_item_id)
    await asUser(member)
    expect(await fails(PLACE_RO, [b.key, group, member, 'b.pdf', '附件', null, false])).toMatch(/hint: attachment_upload_used/)
    await asOwner()
    expect((await database.query('SELECT 1 FROM chat.workspace_items WHERE chat_id = $1 AND kind = $2', [group, 'file'])).rowCount).toBe(2)
  })

  it('a whisper\'s file is no folder file: no item, its upload taken as it is; it cannot be read-only', async () => {
    const group = await newGroup(owner, [member])
    const w = await upload(member, `w-${randomUUID()}`, 'image/png')
    const sent = await send(member, w.key, group, 'w.png', { whisper: true, to: [owner] })
    expect(sent.file_item_id).toBeNull()
    expect(sent.file_blob_id).toBe(w.blob)
    await asOwner()
    expect((await database.query('SELECT 1 FROM chat.workspace_items WHERE chat_id = $1 AND kind = $2', [group, 'file'])).rowCount).toBe(0)
    const r = await upload(member, `r-${randomUUID()}`, 'image/png')
    await asUser(member)
    expect(await fails(COMMIT_NAMED, [r.key, randomUUID(), group, member, 'r.png', true, true, [owner]])).toMatch(/hint: file_place_invalid/)
  })

  it('a DM between two people no longer friends takes no file either way; an empty name is refused either way', async () => {
    const chat = await dm(owner, member)
    const a = await upload(owner, `a-${randomUUID()}`, 'application/pdf')
    await asUser(owner)
    expect(await fails(PLACE_RO, [a.key, chat, owner, 'a.pdf', '附件', null, false])).toMatch(/dm_friendship_required/)
    expect(await fails(COMMIT_NAMED, [a.key, randomUUID(), chat, owner, 'a.pdf', false, false, []])).toMatch(/dm_friendship_required/)
    const group = await newGroup(owner, [member])
    expect(await fails(PLACE_RO, [a.key, group, owner, '  ', '附件', null, false])).toMatch(/file name is required/)
    expect(await fails(COMMIT_NAMED, [a.key, randomUUID(), group, owner, '  ', false, false, []])).toMatch(/file name is required/)
  })

  it('new content that is the content a file already has writes nothing and succeeds either way, read-only too', async () => {
    const group = await newGroup(owner, [member])
    const bytes = `same-${randomUUID()}`
    const first = await upload(member, bytes, 'application/pdf')
    const placed = await placeAs(member, first.key, group, 'locked.pdf', { readOnly: true })
    const read = await stamp(placed.id)
    const again = await upload(member, `x-${randomUUID()}`, 'application/pdf')
    await asOwner()
    await database.query('UPDATE chat.file_blob_uploads SET blob_id = $1 WHERE staging_key = $2', [first.blob, again.key])
    expect(await replace(member, again.key, placed.id, read)).toMatchObject({ id: placed.id })
    expect(await stamp(placed.id)).toBe(read)
    const withMessage = await upload(member, `y-${randomUUID()}`, 'application/pdf')
    await asOwner()
    await database.query('UPDATE chat.file_blob_uploads SET blob_id = $1 WHERE staging_key = $2', [first.blob, withMessage.key])
    await asUser(member)
    const { rows } = await database.query<{ file_item_id: string }>(
      `SELECT * FROM chat.attachment_commit(p_staging_key => $1, p_message_id => $2, p_chat_id => $3, p_sender_user_id => $4, p_file_name => 'locked.pdf',
         p_to_user_ids => '{}', p_item_id => $5, p_expected_updated_at => $6::timestamptz)`, [withMessage.key, randomUUID(), group, member, placed.id, read])
    expect(rows[0]!.file_item_id).toBe(placed.id)
    expect(await stamp(placed.id)).toBe(read)
  })
})

/**
 * A copy in a chat's own folder (chat.workspace_copy_as) and a new text document (chat.workspace_create_document_as)
 * make their file by the same placement as an upload (20261220070000): the same rules, refused the same way.
 */
const COPY = 'SELECT * FROM chat.workspace_copy_as($1,$2)'
const CREATE_DOC = 'SELECT * FROM chat.workspace_create_document_as($1,$2,$3,$4)'
async function storedFile(chatId: string, name: string, blob: string | null, kind = 'file', text: string | null = null): Promise<string> {
  await asOwner()
  const { rows } = await database.query<{ id: string }>(
    `INSERT INTO chat.workspace_items (chat_id, kind, filename, content_type, blob_id, inline_text, size_bytes, source_message_ids, created_by)
     VALUES ($1,$2,$3,'application/pdf',$4,$5,COALESCE(octet_length($5),100),'{}',$6) RETURNING id`, [chatId, kind, name, blob, text, owner])
  return rows[0]!.id
}
describe('a copy and a new document: the same placement as an upload', () => {
  it('a copy of an uploaded file is the file an upload makes: the same bytes, size and type, the copier its writer, writable', async () => {
    const group = await newGroup(owner, [member])
    const placed = await placeAs(member, (await upload(member, `c-${randomUUID()}`, 'application/pdf', 321)).key, group, 'spec.pdf', { readOnly: true })
    await asUser(owner)
    const { rows: [copy] } = await database.query<{ id: string; filename: string; parent_id: string | null; read_only: boolean }>(COPY, [placed.id, owner])
    await asOwner()
    expect(copy).toMatchObject({ filename: 'spec 副本.pdf', parent_id: null, read_only: false })
    const [a, b] = [await item(placed.id), await item(copy!.id)]
    expect({ kind: b.kind, blob_id: b.blob_id, size_bytes: b.size_bytes, content_type: b.content_type, created_by: b.created_by, version: b.version })
      .toEqual({ kind: a.kind, blob_id: a.blob_id, size_bytes: a.size_bytes, content_type: a.content_type, created_by: owner, version: 1 })
  })

  it('in a DM between two people no longer friends, neither a copy nor a new document is made; in a group both are', async () => {
    const chat = await dm(owner, member)
    const doc = await storedFile(chat, 'plan.md', null, 'document', '# plan')
    await asUser(owner)
    expect(await fails(COPY, [doc, owner])).toMatch(/hint: dm_friendship_required/)
    expect(await fails(CREATE_DOC, [chat, owner, 'new.md', 'x'])).toMatch(/hint: dm_friendship_required/)
    const group = await newGroup(owner, [member])
    await asUser(owner)
    const { rows: [made] } = await database.query<{ id: string; kind: string }>(CREATE_DOC, [group, owner, 'new.md', 'x'])
    expect(made).toMatchObject({ kind: 'document' })
    const { rows: [copied] } = await database.query<{ filename: string }>(COPY, [made!.id, owner])
    expect(copied).toMatchObject({ filename: 'new 副本.md' })
  })

  it('a new document: an empty title is an empty name, a text over the limit is too large, naming the limit; a copy of a file with no content left is refused', async () => {
    const group = await newGroup(owner, [member])
    await asUser(owner)
    expect(await fails(CREATE_DOC, [group, owner, '  ', 'x'])).toMatch(/file name is required.*hint: file_place_invalid/)
    await asOwner()
    const { rows: [limit] } = await database.query<{ n: number }>('SELECT chat.workspace_text_max_bytes() AS n')
    await asUser(owner)
    expect(await fails(CREATE_DOC, [group, owner, 'big.md', 'x'.repeat(Number(limit!.n) + 1)])).toMatch(new RegExp(`hint: file_transfer_too_large .*detail: ${limit!.n}$`))
    const gone = await storedFile(group, 'gone.pdf', null)
    await asUser(owner)
    expect(await fails(COPY, [gone, owner])).toMatch(/has no content left.*hint: attachment_source_gone/)
    await asOwner()
    expect(Number((await database.query<{ n: string }>("SELECT count(*) AS n FROM chat.workspace_items WHERE chat_id = $1 AND filename LIKE 'gone%'", [group])).rows[0]!.n)).toBe(1)
  })
})
