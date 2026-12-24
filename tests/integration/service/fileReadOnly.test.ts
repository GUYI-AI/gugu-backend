import { createFixtureGroup } from '../../support/groupFixture'
import { createHash, randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'

/**
 * 只读文件(迁移 20261203000000):
 *   · read_only 在文件生成时定(发送、放进文件夹、新建、复制、转发),之后谁都改不了 —— 连库的属主直接写也不行(HINT file_read_only_fixed);
 *   · 只读文件的内容永远不变:换字节、改正文、换类型都拒(HINT file_read_only,DETAIL = 文件);改名、挪、删照旧;
 *   · 列表、详情说每个文件是不是只读;
 *   · chat.workspace_copy_as「创建可写副本」:新的可写文件,存的文件和原来共用字节,文本文件抄一份正文;在「附件」里的副本放到根上;
 *     设备上的文件、文件夹复制不了;
 *   · 一个只读的文本文件导成活文档以后还是只读。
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

async function asUser(id: string) {
  await database.query('SET LOCAL role TO authenticated')
  await database.query("SELECT set_config('request.jwt.claims', $1, true)", [JSON.stringify({ sub: id, role: 'authenticated' })])
}
async function asServiceRole() {
  await database.query('SET LOCAL role TO service_role')
}
/** The database owner: no role, every privilege; row triggers still judge its writes. */
async function asOwner() {
  await database.query('RESET role')
}
/** The file service's connection: no JWT, only gugu_files' own grants. */
async function asFiles() {
  await database.query('RESET role')
  await database.query("SELECT set_config('request.jwt.claims', '', true)")
  await database.query('SET LOCAL role TO gugu_files')
}
type Refusal = { message: string; hint?: string; detail?: string; code?: string }
async function refused(sql: string, values: unknown[] = []): Promise<Refusal> {
  await database.query('SAVEPOINT expected_failure')
  try {
    await database.query(sql, values)
  } catch (error) {
    await database.query('ROLLBACK TO SAVEPOINT expected_failure')
    return error as Refusal
  }
  await database.query('RELEASE SAVEPOINT expected_failure')
  throw new Error(`expected failure, but succeeded: ${sql}`)
}
async function human(name: string): Promise<string> {
  await asOwner()
  const id = randomUUID()
  await database.query(`INSERT INTO auth.users (id,aud,role,email,raw_app_meta_data,raw_user_meta_data,created_at,updated_at)
    VALUES ($1,'authenticated','authenticated',$2,'{"provider":"email","providers":["email"]}','{}',now(),now())`,
  [id, `${id}@file-read-only.invalid`])
  await database.query(`INSERT INTO identity.users (id, type, display_name) VALUES ($1,'human',$2)
    ON CONFLICT (id) DO UPDATE SET display_name = EXCLUDED.display_name`, [id, name])
  await database.query(`INSERT INTO identity.gugu_devices (device_id,user_id,label,hostname,platform)
    VALUES ($1,$2,'file-read-only fixture','fixture','darwin')`, [`dev-${id}`, id])
  return id
}
async function newGroup(creator: string, initial: string[]): Promise<string> {
  const id = randomUUID()
  await asUser(creator)
  await createFixtureGroup(database, [
    id, 'File read-only', creator, JSON.stringify(initial.map((user_id) => ({ user_id, role: 'member' }))),
  ])
  await asOwner()
  return id
}
const sha = (text: string) => createHash('sha256').update(text).digest('hex')
/** What the attachments function does once it has read the bytes: an upload registered for `by` (service_role). */
async function upload(by: string, content: string, type = 'application/pdf', size = 100): Promise<{ key: string; blob: string }> {
  const key = `staging/${by}/${randomUUID()}`
  await asServiceRole()
  const { rows } = await database.query<{ blob_id: string }>('SELECT * FROM chat.file_blob_register($1,$2,$3,$4,$5)', [by, key, sha(content), size, type])
  await asOwner()
  return { key, blob: rows[0]!.blob_id }
}
type Row = { id: string; chat_id: string; parent_id: string | null; kind: string; filename: string; blob_id: string | null; inline_text: string | null; read_only: boolean; version: number; updated_at: Date }
async function row(id: string): Promise<Row> {
  await asOwner()
  return (await database.query<Row>('SELECT id, chat_id, parent_id, kind, filename, blob_id, inline_text, read_only, version, updated_at FROM chat.workspace_items WHERE id = $1', [id])).rows[0]!
}
const PLACE = 'SELECT * FROM chat.file_place_as($1,$2,$3,$4,$5,$6,$7)'
async function place(by: string, chatId: string, name: string, readOnly: boolean, content = `${name}-${randomUUID()}`, type = 'application/pdf') {
  const u = await upload(by, content, type, Buffer.byteLength(content))
  await asUser(by)
  const { rows } = await database.query<{ id: string; read_only: boolean }>(PLACE, [u.key, chatId, by, name, null, null, readOnly])
  await asOwner()
  return { ...rows[0]!, blob: u.blob }
}
async function createDocument(by: string, chatId: string, title: string, content: string, readOnly: boolean): Promise<string> {
  await asUser(by)
  const { rows } = await database.query<{ id: string }>('SELECT id FROM chat.workspace_create_document_as($1,$2,$3,$4,NULL,NULL,NULL,$5)', [chatId, by, title, content, readOnly])
  await asOwner()
  return rows[0]!.id
}
const COPY = 'SELECT * FROM chat.workspace_copy_as($1,$2,$3,$4)'
type Copied = { id: string; chat_id: string; kind: string; filename: string; parent_id: string | null; path: string; read_only: boolean; created_by: string; source_message_ids: string[] }
async function copy(by: string, itemId: string, name: string | null = null, folder: string | null = null): Promise<Copied> {
  await asUser(by)
  const { rows } = await database.query<Copied>(COPY, [itemId, by, name, folder])
  await asOwner()
  return rows[0]!
}
async function stamp(itemId: string): Promise<string> {
  await asOwner()
  return (await database.query<{ at: string }>("SELECT to_json(updated_at)#>>'{}' AS at FROM chat.workspace_items WHERE id = $1", [itemId])).rows[0]!.at
}

beforeAll(async () => {
  const url = new URL(process.env.GUGU_INTEGRATION_DATABASE_URL ?? process.env.GUGU_DATABASE_URL ?? '')
  if (!['postgres:', 'postgresql:'].includes(url.protocol) || !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) {
    throw new Error('fileReadOnly.test requires a loopback PostgreSQL database')
  }
  database = new Client({ connectionString: url.href })
  await database.connect()
})
afterAll(async () => { await database?.end() })
beforeEach(async () => {
  await database.query('BEGIN')
  // The test connection grants itself gugu_files for this transaction (rolled back); the role name is written out (see
  // workspaceContentThroughFiles: `GRANT … TO CURRENT_USER` crashes the local PG17 stack).
  await database.query("DO $$ BEGIN EXECUTE format('GRANT gugu_files TO %I', current_user); END $$")
  owner = await human('Owner')
  member = await human('Member')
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

describe('read_only is decided when a file is made', () => {
  it('file_place_as and workspace_create_document_as make read-only files when asked; list and detail say so; the default is writable', async () => {
    const group = await newGroup(owner, [member])
    const locked = await place(member, group, 'locked.pdf', true)
    const open = await place(member, group, 'open.pdf', false)
    const lockedDoc = await createDocument(member, group, 'locked.md', '# fixed', true)
    const openDoc = await createDocument(member, group, 'open.md', '# open', false)
    expect(locked.read_only).toBe(true)
    expect(open.read_only).toBe(false)
    expect((await row(lockedDoc)).read_only).toBe(true)
    // Not named: writable (clients released before this change name nothing).
    const plain = await upload(member, `plain-${randomUUID()}`)
    await asUser(member)
    const [defaulted] = (await database.query<{ id: string; read_only: boolean }>('SELECT id, read_only FROM chat.file_place_as($1,$2,$3,$4)', [plain.key, group, member, 'plain.pdf'])).rows
    expect(defaulted!.read_only).toBe(false)

    await asUser(member)
    const listed = (await database.query<{ filename: string; read_only: boolean }>(
      "SELECT filename, read_only FROM chat.workspace_list_as($1,$2) WHERE kind <> 'folder' ORDER BY filename", [group, member])).rows
    expect(listed).toEqual([
      { filename: 'locked.md', read_only: true }, { filename: 'locked.pdf', read_only: true },
      { filename: 'open.md', read_only: false }, { filename: 'open.pdf', read_only: false }, { filename: 'plain.pdf', read_only: false },
    ])
    for (const [id, readOnly] of [[locked.id, true], [lockedDoc, true], [openDoc, false]] as const) {
      await asUser(owner)
      expect((await database.query<{ read_only: boolean }>('SELECT read_only FROM chat.workspace_get_as($1,$2)', [id, owner])).rows).toEqual([{ read_only: readOnly }])
    }
  })

  it('never changes after, in either direction, not even by the database owner (HINT file_read_only_fixed)', async () => {
    const group = await newGroup(owner, [member])
    const locked = await place(member, group, 'locked.pdf', true)
    const open = await place(member, group, 'open.pdf', false)
    await asOwner()
    expect(await refused('UPDATE chat.workspace_items SET read_only = false WHERE id = $1', [locked.id])).toMatchObject({ hint: 'file_read_only_fixed' })
    expect(await refused('UPDATE chat.workspace_items SET read_only = true WHERE id = $1', [open.id])).toMatchObject({ hint: 'file_read_only_fixed' })
    // A member has no direct write at all; the column is no door either.
    await asUser(owner)
    expect((await refused('UPDATE chat.workspace_items SET read_only = false WHERE id = $1', [locked.id])).message).toMatch(/permission denied/)
    expect(await row(locked.id)).toMatchObject({ read_only: true })
    expect(await row(open.id)).toMatchObject({ read_only: false })
  })
})

describe('a read-only file\'s content never changes', () => {
  it('file_replace_as refuses new bytes (HINT file_read_only, DETAIL the file); the same upload replaces a writable file', async () => {
    const group = await newGroup(owner, [member])
    const locked = await place(member, group, 'locked.pdf', true)
    const open = await place(member, group, 'open.pdf', false)
    const next = await upload(member, `next-${randomUUID()}`)
    const [lockedAt, openAt] = [await stamp(locked.id), await stamp(open.id)]
    await asUser(member)
    const refusal = await refused('SELECT * FROM chat.file_replace_as($1,$2,$3,NULL,$4)', [next.key, locked.id, member, lockedAt])
    expect(refusal).toMatchObject({ hint: 'file_read_only', detail: locked.id })
    expect(refusal.message).toMatch(/^locked\.pdf is read-only/)
    // @@@legacy-shim: a client naming only a version is refused the same way.
    await asUser(member)
    expect(await refused('SELECT * FROM chat.file_replace_as($1,$2,$3,1)', [next.key, locked.id, member])).toMatchObject({ hint: 'file_read_only' })
    expect((await row(locked.id)).blob_id).toBe(locked.blob)
    await asUser(member)
    await database.query('SELECT * FROM chat.file_replace_as($1,$2,$3,NULL,$4)', [next.key, open.id, member, openAt])
    expect((await row(open.id)).blob_id).toBe(next.blob)
  })

  it('new content sent in a message (attachment_commit with an item) is refused for a read-only file; a send cannot make an existing file read-only', async () => {
    const group = await newGroup(owner, [member])
    const locked = await place(member, group, 'locked.pdf', true)
    const open = await place(member, group, 'open.pdf', false)
    const next = await upload(member, `next-${randomUUID()}`)
    const COMMIT = `SELECT * FROM chat.attachment_commit(p_staging_key=>$1,p_message_id=>$2,p_chat_id=>$3,p_sender_user_id=>$4,p_file_name=>$5,
      p_item_id=>$6,p_expected_updated_at=>$7,p_read_only=>$8)`
    const [lockedAt, openAt] = [await stamp(locked.id), await stamp(open.id)]
    await asUser(member)
    expect(await refused(COMMIT, [next.key, randomUUID(), group, member, 'locked.pdf', locked.id, lockedAt, false]))
      .toMatchObject({ hint: 'file_read_only' })
    await asUser(member)
    expect(await refused(COMMIT, [next.key, randomUUID(), group, member, 'open.pdf', open.id, openAt, true]))
      .toMatchObject({ hint: 'file_place_invalid' })
    // 对照:a writable file takes it; the message is about the file (file_version 1, @@@legacy-shim).
    await asUser(member)
    const sent = (await database.query<{ file_item_id: string; file_version: number }>(COMMIT, [next.key, randomUUID(), group, member, 'open.pdf', open.id, openAt, false])).rows[0]!
    expect(sent).toMatchObject({ file_item_id: open.id, file_version: 1 })
    expect(await row(open.id)).toMatchObject({ blob_id: next.blob, read_only: false })
    expect((await row(locked.id)).blob_id).toBe(locked.blob)
  })

  it('direct writes of its text, bytes or type are refused (HINT file_read_only), the file service\'s too; a writable document takes the same write', async () => {
    const group = await newGroup(owner, [member])
    const lockedDoc = await createDocument(member, group, 'locked.md', '# fixed', true)
    const openDoc = await createDocument(member, group, 'open.md', '# open', false)
    const locked = await place(member, group, 'locked.pdf', true)
    const other = await upload(member, `other-${randomUUID()}`)
    const before = await row(lockedDoc)
    await asOwner()
    expect(await refused('UPDATE chat.workspace_items SET inline_text = $2, size_bytes = octet_length($2) WHERE id = $1', [lockedDoc, '# changed']))
      .toMatchObject({ hint: 'file_read_only', detail: lockedDoc })
    expect(await refused('UPDATE chat.workspace_items SET blob_id = $2 WHERE id = $1', [locked.id, other.blob])).toMatchObject({ hint: 'file_read_only' })
    expect(await refused("UPDATE chat.workspace_items SET content_type = 'text/plain' WHERE id = $1", [locked.id])).toMatchObject({ hint: 'file_read_only' })
    await asFiles()
    expect(await refused('SELECT files_api.store($1, (SELECT epoch FROM files_api.item_epoch($1)), $2, $3, octet_length($3), NULL) AS n',
      [lockedDoc, Buffer.from([1]), 'from the file service'])).toMatchObject({ hint: 'file_read_only' })
    expect(await row(lockedDoc)).toEqual(before)
    // 对照:the file service writes a writable document.
    await asFiles()
    expect((await database.query('SELECT files_api.store($1, (SELECT epoch FROM files_api.item_epoch($1)), $2, $3, octet_length($3), NULL) AS n',
      [openDoc, Buffer.from([1]), 'from the file service'])).rows).toEqual([{ n: 1 }])
    expect((await row(openDoc)).inline_text).toBe('from the file service')
  })

  it('renaming, moving and deleting a read-only file work as before', async () => {
    const group = await newGroup(owner, [member])
    const locked = await place(member, group, 'locked.pdf', true)
    await asUser(member)
    expect((await database.query<{ path: string; read_only?: boolean }>('SELECT path FROM chat.workspace_move_as($1,$2,NULL,$3)', [locked.id, member, 'renamed.pdf'])).rows)
      .toEqual([{ path: 'renamed.pdf' }])
    await asUser(member)
    expect((await database.query<{ path: string }>('SELECT path FROM chat.workspace_move_as($1,$2,$3)', [locked.id, member, 'Archive'])).rows)
      .toEqual([{ path: 'Archive/renamed.pdf' }])
    expect(await row(locked.id)).toMatchObject({ read_only: true, blob_id: locked.blob, filename: 'renamed.pdf' })
    await asUser(member)
    expect((await database.query('SELECT id FROM chat.workspace_delete_as($1,$2)', [locked.id, member])).rows).toEqual([{ id: locked.id }])
    await asOwner()
    expect((await database.query('SELECT 1 FROM chat.workspace_items WHERE id = $1', [locked.id])).rowCount).toBe(0)
  })

  it('a read-only stored text file imported as a live document stays read-only', async () => {
    const group = await newGroup(owner, [member])
    const text = '# imported\n'
    const locked = await place(member, group, 'old.md', true, text, 'text/markdown')
    expect((await row(locked.id)).kind).toBe('file')
    await asServiceRole()
    expect((await database.query('SELECT chat.workspace_import_document($1,$2,$3::jsonb) AS imported',
      [locked.id, locked.blob, JSON.stringify({ text, content_type: 'text/markdown' })])).rows[0]).toEqual({ imported: true })
    expect(await row(locked.id)).toMatchObject({ kind: 'document', inline_text: text, blob_id: null, read_only: true })
    await asOwner()
    expect(await refused('UPDATE chat.workspace_items SET inline_text = $2 WHERE id = $1', [locked.id, '# edited'])).toMatchObject({ hint: 'file_read_only' })
  })
})

describe('workspace_copy_as makes a writable copy', () => {
  it('a stored file: a new writable file beside it sharing its bytes, named "<name> 副本.<ext>"; the copy takes new bytes, the original keeps its own', async () => {
    const group = await newGroup(owner, [member])
    await asUser(member)
    await database.query('SELECT * FROM chat.workspace_mkdir_as($1,$2,$3)', [group, member, 'Specs'])
    const u = await upload(member, `spec-${randomUUID()}`)
    await asUser(member)
    const [locked] = (await database.query<{ id: string; parent_id: string }>(PLACE, [u.key, group, member, 'spec.pdf', 'Specs', null, true])).rows
    const copied = await copy(owner, locked!.id)
    expect(copied).toMatchObject({ chat_id: group, kind: 'file', filename: 'spec 副本.pdf', parent_id: locked!.parent_id, path: 'Specs/spec 副本.pdf',
      read_only: false, created_by: owner, source_message_ids: [] })
    expect(copied.id).not.toBe(locked!.id)
    expect(await row(copied.id)).toMatchObject({ blob_id: u.blob, version: 1 })
    // A name of its own, and a folder of its own.
    expect(await copy(member, locked!.id, 'mine.pdf', 'Drafts')).toMatchObject({ filename: 'mine.pdf', path: 'Drafts/mine.pdf', read_only: false })
    // A name without an extension.
    const bare = await place(member, group, 'README', true)
    expect((await copy(member, bare.id)).filename).toBe('README 副本')

    const next = await upload(owner, `next-${randomUUID()}`)
    const copiedAt = await stamp(copied.id)
    await asUser(owner)
    await database.query('SELECT * FROM chat.file_replace_as($1,$2,$3,NULL,$4)', [next.key, copied.id, owner, copiedAt])
    expect((await row(copied.id)).blob_id).toBe(next.blob)
    expect(await row(locked!.id)).toMatchObject({ blob_id: u.blob, read_only: true })
  })

  it('a file in the system attachments folder: the copy goes to the top of the folder (it was not sent)', async () => {
    const group = await newGroup(owner, [member])
    const u = await upload(member, `sent-${randomUUID()}`, 'image/png', 1234)
    await asUser(member)
    const sent = (await database.query<{ file_item_id: string; file_version: number }>(
      'SELECT * FROM chat.attachment_commit(p_staging_key=>$1,p_message_id=>$2,p_chat_id=>$3,p_sender_user_id=>$4,p_file_name=>$5,p_read_only=>true)',
      [u.key, randomUUID(), group, member, 'photo.png'])).rows[0]!
    expect(sent.file_version).toBe(1)
    await asOwner()
    const source = (await database.query<{ read_only: boolean; folder_role: string }>(
      'SELECT w.read_only, f.system_role AS folder_role FROM chat.workspace_items w JOIN chat.workspace_items f ON f.id = w.parent_id WHERE w.id = $1', [sent.file_item_id])).rows[0]!
    expect(source).toEqual({ read_only: true, folder_role: 'attachments' })
    const copied = await copy(owner, sent.file_item_id)
    expect(copied).toMatchObject({ parent_id: null, path: 'photo 副本.png', read_only: false })
    expect((await row(copied.id)).blob_id).toBe(u.blob)
  })

  it('a text document: a new writable document holding the same text, which then takes edits while the original stays', async () => {
    const group = await newGroup(owner, [member])
    const locked = await createDocument(member, group, 'plan.md', '# the plan\n', true)
    const copied = await copy(member, locked)
    expect(copied).toMatchObject({ kind: 'document', filename: 'plan 副本.md', read_only: false })
    expect(await row(copied.id)).toMatchObject({ inline_text: '# the plan\n', blob_id: null })
    await asFiles()
    expect((await database.query('SELECT files_api.store($1, (SELECT epoch FROM files_api.item_epoch($1)), $2, $3, octet_length($3), NULL) AS n', [copied.id, null, '# my plan\n'])).rows).toEqual([{ n: 1 }])
    expect((await row(copied.id)).inline_text).toBe('# my plan\n')
    expect((await row(locked)).inline_text).toBe('# the plan\n')
  })

  it('refused: a folder (file_place_invalid), a file kept on a device until it is uploaded (file_upload_needed), a reader outside the chat', async () => {
    const group = await newGroup(owner, [member])
    const outsider = await human('Outsider')
    await asUser(member)
    const [folder] = (await database.query<{ id: string }>('SELECT id FROM chat.workspace_mkdir_as($1,$2,$3)', [group, member, 'Box'])).rows
    await asUser(member)
    expect(await refused(COPY, [folder!.id, member, null, null])).toMatchObject({ hint: 'file_place_invalid' })
    await asOwner()
    const { rows: [onDevice] } = await database.query<{ id: string }>(
      `INSERT INTO chat.workspace_items (chat_id, kind, filename, content_type, size_bytes, source_message_ids, created_by,
         sha256, host_device_id, host_project_id, relative_path)
       VALUES ($1,'file','kept.pdf','application/pdf',9,'{}',$2,$3,$4,'device-store','kept.pdf') RETURNING id`,
      [group, member, 'ab'.repeat(32), `dev-${member}`])
    await asUser(member)
    expect(await refused(COPY, [onDevice!.id, member, null, null])).toMatchObject({ hint: 'file_upload_needed', detail: onDevice!.id })
    const doc = await createDocument(member, group, 'a.md', 'x', true)
    await asUser(outsider)
    expect(await refused(COPY, [doc, outsider, null, null])).toMatchObject({ hint: 'workspace_item_not_found' })
    // Nothing was made.
    await asOwner()
    expect((await database.query("SELECT filename FROM chat.workspace_items WHERE chat_id = $1 AND filename LIKE '%副本%'", [group])).rows).toEqual([])
  })
})
