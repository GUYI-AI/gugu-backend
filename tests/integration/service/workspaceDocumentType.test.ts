import { createFixtureGroup } from '../../support/groupFixture'
import { randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { registeredUpload } from '../../support/registeredUpload'

/**
 * A document's format is its name (migration 20261126130000): its content type comes from the name's suffix, through every
 * door that names one; a name without a text suffix is refused with HINT workspace_document_type. Each case BEGIN…ROLLBACK.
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
async function asService() {
  await database.query('RESET role')
}
/** The refusal as one line: message | hint | detail. */
async function fails(sql: string, values: unknown[] = []): Promise<string> {
  await database.query('SAVEPOINT expected_failure')
  try {
    await database.query(sql, values)
  } catch (error) {
    await database.query('ROLLBACK TO SAVEPOINT expected_failure')
    const e = error as Error & { hint?: string; detail?: string }
    return `${e.message} | hint: ${e.hint ?? ''} | detail: ${e.detail ?? ''}`
  }
  await database.query('RELEASE SAVEPOINT expected_failure')
  throw new Error(`expected failure, but succeeded: ${sql}`)
}
async function human(name: string): Promise<string> {
  await asService()
  const id = randomUUID()
  await database.query(`INSERT INTO auth.users (id,aud,role,email,raw_app_meta_data,raw_user_meta_data,created_at,updated_at)
    VALUES ($1,'authenticated','authenticated',$2,'{"provider":"email","providers":["email"]}','{}',now(),now())`,
  [id, `${id}@workspace-document-type.invalid`])
  await database.query(`INSERT INTO identity.users (id, type, display_name) VALUES ($1,'human',$2)
    ON CONFLICT (id) DO UPDATE SET display_name = EXCLUDED.display_name`, [id, name])
  return id
}
async function newGroup(creator: string, initial: string[]): Promise<string> {
  const id = randomUUID()
  await asUser(creator)
  await createFixtureGroup(database, [
    id, 'Document type', creator, JSON.stringify(initial.map((user_id) => ({ user_id, role: 'member' }))),
  ])
  await asService()
  return id
}
async function rpc<Row = Record<string, unknown>>(caller: string, sql: string, values: unknown[]): Promise<Row[]> {
  await asUser(caller)
  const { rows } = await database.query<Row>(sql, values)
  await asService()
  return rows
}

beforeAll(async () => {
  const url = new URL(process.env.GUGU_INTEGRATION_DATABASE_URL ?? process.env.GUGU_DATABASE_URL ?? '')
  if (!['postgres:', 'postgresql:'].includes(url.protocol) || !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) {
    throw new Error('workspaceDocumentType.test requires a loopback PostgreSQL database')
  }
  database = new Client({ connectionString: url.href })
  await database.connect()
})
afterAll(async () => { await database?.end() })
beforeEach(async () => {
  await database.query('BEGIN')
  owner = await human('Owner')
  member = await human('Member')
})
afterEach(async () => {
  if (!database) return
  try {
    await asService()
    await database.query('SET CONSTRAINTS ALL IMMEDIATE')
  } finally {
    await database.query('ROLLBACK')
  }
})

const create = (caller: string, chat: string, name: string, content = '') =>
  rpc<{ id: string; filename: string; content_type: string }>(caller, 'SELECT id, filename, content_type FROM chat.workspace_create_document_as($1,$2,$3,$4)', [chat, caller, name, content])
const rename = (caller: string, id: string, name: string) =>
  rpc<{ filename: string; content_type: string }>(caller, 'SELECT filename, content_type FROM chat.workspace_move_as($1,$2,NULL,$3)', [id, caller, name])

describe('a document\'s type is its name', () => {
  it('create: the suffix gives the type, whatever type the caller sends; no text suffix is refused, never guessed', async () => {
    const group = await newGroup(owner, [member])
    expect(await create(owner, group, '周报.md', '# 周报')).toEqual([expect.objectContaining({ filename: '周报.md', content_type: 'text/markdown' })])
    expect(await create(owner, group, 'STATE.JSON', '{}')).toEqual([expect.objectContaining({ content_type: 'application/json' })])
    expect(await create(owner, group, 'table.csv')).toEqual([expect.objectContaining({ content_type: 'text/csv' })])
    expect(await create(owner, group, 'events.ics')).toEqual([expect.objectContaining({ content_type: 'text/calendar' })])
    expect(await create(owner, group, 'runs.jsonl')).toEqual([expect.objectContaining({ content_type: 'text/plain' })])
    // An older client still sends p_content_type: the name decides.
    expect(await rpc(owner, 'SELECT content_type FROM chat.workspace_create_document_as($1,$2,$3,$4,$5)', [group, owner, 'page.html', '<p>', 'text/markdown']))
      .toEqual([{ content_type: 'text/html' }])
    // A clash keeps the suffix: 「周报 (2).md」 is still markdown.
    expect(await create(owner, group, '周报.md')).toEqual([expect.objectContaining({ filename: '周报 (2).md', content_type: 'text/markdown' })])
    await asUser(owner)
    for (const bare of ['架构大活总览', '栖页 2.0 发布页', 'deck.pdf', 'notes.']) {
      expect(await fails('SELECT * FROM chat.workspace_create_document_as($1,$2,$3,$4)', [group, owner, bare, '# x']))
        .toBe(`「${bare}」没有文本文件的后缀:文档的名字以它的类型结尾,如 .md、.txt、.json、.csv、.html | hint: workspace_document_type | detail: `)
    }
  })

  it('rename: the type follows the name; a bare name or a switch to or from JSON is refused; a move keeping the name is free', async () => {
    const group = await newGroup(owner, [member])
    const [doc] = await create(owner, group, 'plan.md', '# plan')
    expect(await rename(owner, doc!.id, 'plan.txt')).toEqual([{ filename: 'plan.txt', content_type: 'text/plain' }])
    await asUser(owner)
    expect(await fails('SELECT * FROM chat.workspace_move_as($1,$2,NULL,$3)', [doc!.id, owner, 'plan']))
      .toBe('「plan」没有文本文件的后缀:文档的名字以它的类型结尾,如 .md、.txt、.json、.csv、.html | hint: workspace_document_type | detail: ')
    expect(await fails('SELECT * FROM chat.workspace_move_as($1,$2,NULL,$3)', [doc!.id, owner, 'plan.json']))
      .toBe('「plan.txt」不能改名为「plan.json」:JSON 文件的名字以 .json 结尾,别的文本文件不能改成 .json | hint: workspace_document_type | detail: ')
    const [json] = await create(owner, group, 'state.json', '{}')
    await asUser(owner)
    expect(await fails('SELECT * FROM chat.workspace_move_as($1,$2,NULL,$3)', [json!.id, owner, 'state.md'])).toMatch(/\| hint: workspace_document_type \|/)
    // A document made before the rule keeps its bare name and type, and still moves.
    await asService()
    // Written as an old row was, with this session's triggers off (no DDL: suites run beside this one).
    await database.query('SET LOCAL session_replication_role = replica')
    const { rows: [legacy] } = await database.query<{ id: string }>(
      `INSERT INTO chat.workspace_items (chat_id, kind, filename, content_type, inline_text, created_by) VALUES ($1,'document','旧文档','text/markdown','x',$2) RETURNING id`, [group, owner])
    await database.query('SET LOCAL session_replication_role = origin')
    const [folder] = await rpc<{ id: string }>(owner, 'SELECT id FROM chat.workspace_mkdir_as($1,$2,$3)', [group, owner, '归档'])
    expect(await rpc(owner, 'SELECT filename, content_type FROM chat.workspace_move_as($1,$2,$3)', [legacy!.id, owner, folder!.id]))
      .toEqual([{ filename: '旧文档', content_type: 'text/markdown' }])
    expect(await rename(owner, legacy!.id, '旧文档.md')).toEqual([{ filename: '旧文档.md', content_type: 'text/markdown' }])
  })

  it('a stored file is not a document: its name stays its own', async () => {
    const group = await newGroup(owner, [member])
    const upload = await registeredUpload(database, owner)
    expect(await rpc(owner, 'SELECT filename, content_type FROM chat.file_place_as($1,$2,$3,$4)', [upload.key, group, owner, 'Makefile']))
      .toEqual([{ filename: 'Makefile', content_type: 'application/octet-stream' }])
  })
})
