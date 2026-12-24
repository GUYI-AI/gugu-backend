import { createFixtureGroup } from '../../support/groupFixture'
import { randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { registeredUpload } from '../../support/registeredUpload'

/**
 * 群文件夹的拒绝都带 HINT 码(迁移 20261017194409):不是成员 workspace_not_member、没有这个条目 workspace_item_not_found;
 * 只读文件换内容 file_read_only(DETAIL = 这个文件,20261203000000);message 一字不改。一个文件只有一份内容:版本号
 * 不再是锁,也没有「没有这一版」(@@@legacy-shim,版本号永远是 1)。
 * 每条用例 BEGIN…ROLLBACK。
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
  [id, `${id}@workspace-error-hints.invalid`])
  await database.query(`INSERT INTO identity.users (id, type, display_name) VALUES ($1,'human',$2)
    ON CONFLICT (id) DO UPDATE SET display_name = EXCLUDED.display_name`, [id, name])
  return id
}
async function newGroup(creator: string, initial: string[]): Promise<string> {
  const id = randomUUID()
  await asUser(creator)
  await createFixtureGroup(database, [
    id, 'Error hints', creator, JSON.stringify(initial.map((user_id) => ({ user_id, role: 'member' }))),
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
    throw new Error('workspaceErrorHints.test requires a loopback PostgreSQL database')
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

describe('拒绝带码,message 照旧', () => {
  it('不是成员、没有这个条目;老客户端的版本号既不拒也不锁', async () => {
    const group = await newGroup(owner, [member])
    const outsider = await human('Outsider')
    const [doc] = await rpc<{ id: string }>(owner, 'SELECT id FROM chat.workspace_create_document_as($1,$2,$3,$4)', [group, owner, 'a.md', 'x'])
    await asUser(outsider)
    expect(await fails('SELECT * FROM chat.workspace_list_as($1,$2)', [group, outsider]))
      .toBe(`workspace: ${group} is not a chat you are a member of | hint: workspace_not_member | detail: `)
    expect(await fails('SELECT * FROM chat.workspace_get_as($1,$2)', [doc!.id, outsider]))
      .toBe(`workspace item not found: ${doc!.id} | hint: workspace_item_not_found | detail: `)
    expect(await fails('SELECT * FROM chat.workspace_get_as($1,$2)', ['not-a-uuid', outsider]))
      .toBe('workspace item not found: not-a-uuid | hint: workspace_item_not_found | detail: ')
    // @@@legacy-shim:老客户端报的版本号不是锁,也读不出「别的版本」—— 照旧改名,回的是文件现在的样子(版本号 1)。
    await asUser(owner)
    expect((await rpc<{ n: number; inline_text: string }>(owner, 'SELECT n, inline_text FROM chat.workspace_version_as($1,$2,$3)', [doc!.id, owner, 9])))
      .toEqual([{ n: 1, inline_text: 'x' }])
    expect((await rpc<{ version: number; filename: string }>(owner, 'SELECT version, filename FROM chat.workspace_move_as($1,$2,NULL,$3,$4)', [doc!.id, owner, 'b.md', 7])))
      .toEqual([{ version: 1, filename: 'b.md' }])
  })

  it('只读文件换内容:hint file_read_only,DETAIL 是这个文件;对照:可写的照换', async () => {
    const group = await newGroup(owner, [member])
    const [first, next] = [await registeredUpload(database, owner), await registeredUpload(database, owner)]
    const [locked] = await rpc<{ id: string }>(owner, 'SELECT id FROM chat.file_place_as($1,$2,$3,$4,NULL,NULL,true)', [first.key, group, owner, 'a.pdf'])
    await asUser(owner)
    expect(await fails('SELECT * FROM chat.file_replace_as($1,$2,$3,1)', [next.key, locked!.id, owner]))
      .toMatch(new RegExp(`^a\\.pdf is read-only: .* \\| hint: file_read_only \\| detail: ${locked!.id}$`))
    await database.query('RESET role')
    const [file] = await rpc<{ id: string }>(owner, 'SELECT id FROM chat.file_place_as($1,$2,$3,$4)', [(await registeredUpload(database, owner)).key, group, owner, 'b.pdf'])
    expect(await rpc<{ version: number }>(owner, 'SELECT version FROM chat.file_replace_as($1,$2,$3,1)', [next.key, file!.id, owner]))
      .toEqual([{ version: 1 }])
  })
})
