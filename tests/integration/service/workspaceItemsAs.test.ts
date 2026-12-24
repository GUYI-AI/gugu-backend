import { createFixtureGroup } from '../../support/groupFixture'
import { createHash, randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'

/**
 * chat.workspace_items_as(chat, item ids, as): a few named items of a chat in one read, for the images an App page showed
 * beside the one it opens (API 57 `among`) — the client listed the whole chat for them on every click before.
 *   · a member gets the items of the chat it names, in the order asked, each once, with their availability;
 *   · an id of another chat, or of nothing, is not answered;
 *   · someone not in the chat is refused (HINT workspace_not_member), as the chat's list refuses them;
 *   · more than 500 ids are refused.
 * Each refusal has its positive control; every case is BEGIN…ROLLBACK.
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
  [id, `${id}@workspace-items-as.invalid`])
  await database.query(`INSERT INTO identity.users (id, type, display_name) VALUES ($1,'human',$2)
    ON CONFLICT (id) DO UPDATE SET display_name = EXCLUDED.display_name`, [id, name])
  await database.query(`INSERT INTO identity.gugu_devices (device_id,user_id,label,hostname,platform)
    VALUES ($1,$2,'workspace-items-as fixture','fixture','darwin')`, [`dev-${id}`, id])
  return id
}
async function newGroup(creator: string, initial: string[]): Promise<string> {
  const id = randomUUID()
  await asUser(creator)
  await createFixtureGroup(database, [
    id, 'Workspace items as', creator, JSON.stringify(initial.map((user_id) => ({ user_id, role: 'member' }))),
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
const PLACE = 'SELECT * FROM chat.file_place_as($1,$2,$3,$4,$5,$6,$7)'
async function place(by: string, chatId: string, name: string, readOnly: boolean, content = `${name}-${randomUUID()}`, type = 'application/pdf') {
  const u = await upload(by, content, type, Buffer.byteLength(content))
  await asUser(by)
  const { rows } = await database.query<{ id: string; read_only: boolean }>(PLACE, [u.key, chatId, by, name, null, null, readOnly])
  await asOwner()
  return { ...rows[0]!, blob: u.blob }
}
beforeAll(async () => {
  const url = new URL(process.env.GUGU_INTEGRATION_DATABASE_URL ?? process.env.GUGU_DATABASE_URL ?? '')
  if (!['postgres:', 'postgresql:'].includes(url.protocol) || !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) {
    throw new Error('workspaceItemsAs.test requires a loopback PostgreSQL database')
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
    await asOwner()
    await database.query('SET CONSTRAINTS ALL IMMEDIATE')
  } finally {
    await database.query('ROLLBACK')
  }
})


const ITEMS = 'SELECT id, kind, filename, content_type, availability FROM chat.workspace_items_as($1,$2::uuid[],$3)'
type Item = { id: string; kind: string; filename: string; content_type: string | null; availability: string }
async function items(by: string, chatId: string, ids: string[]): Promise<Item[]> {
  await asUser(by)
  const { rows } = await database.query<Item>(ITEMS, [chatId, ids, by])
  await asOwner()
  return rows
}

describe('workspace_items_as', () => {
  it('answers a member the named items of its chat, in the order asked, each once, with their availability', async () => {
    const group = await newGroup(owner, [member])
    const a = await place(member, group, 'a.png', false, `a-${randomUUID()}`, 'image/png')
    const b = await place(member, group, 'b.png', false, `b-${randomUUID()}`, 'image/png')
    const c = await place(member, group, 'c.pdf', false)
    const read = await items(member, group, [c.id, a.id, b.id, a.id])
    expect(read.map((item) => [item.filename, item.kind, item.availability])).toEqual([
      ['c.pdf', 'file', 'available'], ['a.png', 'file', 'available'], ['b.png', 'file', 'available'],
    ])
    expect(read.find((item) => item.id === a.id)?.content_type).toBe('image/png')
  })

  it('leaves out an id of another chat and an id of nothing', async () => {
    const group = await newGroup(owner, [member])
    const other = await newGroup(owner, [member])
    const here = await place(member, group, 'here.png', false, `here-${randomUUID()}`, 'image/png')
    const there = await place(member, other, 'there.png', false, `there-${randomUUID()}`, 'image/png')
    expect((await items(member, group, [here.id, there.id, randomUUID()])).map((item) => item.id)).toEqual([here.id])
    // Control: the other chat's item is answered when that chat is the one named.
    expect((await items(member, other, [here.id, there.id])).map((item) => item.id)).toEqual([there.id])
  })

  it('refuses someone not in the chat, as its list does', async () => {
    const group = await newGroup(owner, [member])
    const outsider = await human('Outsider')
    const file = await place(member, group, 'x.png', false, `x-${randomUUID()}`, 'image/png')
    await asUser(outsider)
    const refusal = await refused(ITEMS, [group, [file.id], outsider])
    expect(refusal.hint).toBe('workspace_not_member')
    await asUser(outsider)
    expect((await refused('SELECT * FROM chat.workspace_list_as($1,$2)', [group, outsider])).hint).toBe('workspace_not_member')
    await asOwner()
    // Control: the owner, a member, reads it.
    expect((await items(owner, group, [file.id])).map((item) => item.id)).toEqual([file.id])
  })

  it('refuses more than 500 ids', async () => {
    const group = await newGroup(owner, [member])
    const file = await place(member, group, 'y.png', false, `y-${randomUUID()}`, 'image/png')
    await asUser(member)
    const refusal = await refused(ITEMS, [group, [file.id, ...Array.from({ length: 500 }, () => randomUUID())], member])
    expect(refusal.message).toContain('at most 500 items')
    await asOwner()
    // Control: 500 are read.
    expect((await items(member, group, [file.id, ...Array.from({ length: 499 }, () => randomUUID())])).map((item) => item.id)).toEqual([file.id])
  })
})
