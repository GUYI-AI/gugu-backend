import { createFixtureGroup } from '../../support/groupFixture'
import { createHash, randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'

/**
 * chat.attachments_call_for (20261205130000_attachments_service_place): the service role uploading and placing a new file
 * for an account, every check the account's own (seat, identity, upload ownership), nothing but those calls admitted.
 * Each case runs in BEGIN…ROLLBACK.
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
    const e = error as Error & { hint?: string; code?: string }
    return `${e.message} | hint: ${e.hint ?? ''} | code: ${e.code ?? ''}`
  }
  await database.query('RELEASE SAVEPOINT expected_failure')
  throw new Error(`expected failure, but succeeded: ${sql}`)
}
async function human(name: string): Promise<string> {
  await asOwner()
  const id = randomUUID()
  await database.query(`INSERT INTO auth.users (id,aud,role,email,raw_app_meta_data,raw_user_meta_data,created_at,updated_at)
    VALUES ($1,'authenticated','authenticated',$2,'{"provider":"email","providers":["email"]}','{}',now(),now())`,
  [id, `${id}@attachments-call-for.invalid`])
  await database.query(`INSERT INTO identity.users (id, type, display_name) VALUES ($1,'human',$2)
    ON CONFLICT (id) DO UPDATE SET display_name = EXCLUDED.display_name`, [id, name])
  await database.query(`INSERT INTO identity.gugu_devices (device_id,user_id,label,hostname,platform)
    VALUES ($1,$2,'attachments-call-for fixture','fixture','darwin')`, [`dev-${id}`, id])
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
    id, 'Attachments call for', creator, JSON.stringify(initial.map((user_id) => ({ user_id, role: 'member' }))),
  ])
  await asOwner()
  return id
}
const sha = (text: string) => createHash('sha256').update(text).digest('hex')
/** What the attachments function does once it has read the bytes: an upload registered for `by` (service_role). */
async function upload(by: string, content: string, type = 'image/png', size = 1234): Promise<{ key: string; blob: string }> {
  const key = `staging/${by}/${randomUUID()}`
  await asServiceRole()
  const { rows } = await database.query<{ blob_id: string }>('SELECT * FROM chat.file_blob_register($1,$2,$3,$4,$5,$6,$7)', [by, key, sha(content), size, type, 640, 480])
  await asOwner()
  return { key, blob: rows[0]!.blob_id }
}
beforeAll(async () => {
  const url = new URL(process.env.GUGU_INTEGRATION_DATABASE_URL ?? process.env.GUGU_DATABASE_URL ?? '')
  if (!['postgres:', 'postgresql:'].includes(url.protocol) || !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) {
    throw new Error('attachmentsCallFor.test requires a loopback PostgreSQL database')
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


const CALL = 'SELECT chat.attachments_call_for($1,$2,$3) AS r'
/** The service (service_role) making `fn` as `account`; the claims it leaves behind. */
async function callFor(account: string, fn: string, args: Record<string, unknown>) {
  await asServiceRole()
  await database.query("SELECT set_config('request.jwt.claims', $1, true)", ['{"role":"service_role"}'])
  const { rows } = await database.query<{ r: unknown }>(CALL, [account, fn, JSON.stringify(args)])
  const after = (await database.query<{ c: string }>("SELECT current_setting('request.jwt.claims', true) AS c")).rows[0]!.c
  await asOwner()
  return { r: rows[0]!.r, claimsAfter: after }
}
const placeArgs = (key: string, chat: string, as: string, name = 'video.mp4') =>
  ({ p_staging_key: key, p_chat_id: chat, p_as_user_id: as, p_file_name: name, p_folder: null, p_source_message_ids: [], p_read_only: false })

describe('chat.attachments_call_for: the service places a file for an account, with that account\'s own checks', () => {
  it('places for a member as the member; the service role\'s claims are back afterwards', async () => {
    const group = await newGroup(owner, [member])
    const { key, blob } = await upload(member, `video-${randomUUID()}`, 'video/mp4', 4321)
    const { r, claimsAfter } = await callFor(member, 'file_place_as', placeArgs(key, group, member))
    const placed = (r as { id: string; chat_id: string; created_by: string; filename: string }[])[0]!
    expect(placed).toMatchObject({ chat_id: group, created_by: member, filename: 'video.mp4' })
    expect((await database.query('SELECT 1 FROM chat.workspace_items WHERE id = $1 AND blob_id = $2', [placed.id, blob])).rowCount).toBe(1)
    expect(claimsAfter).toBe('{"role":"service_role"}')
  })

  it('places as the account\'s own agent sitting in the conversation', async () => {
    const group = await newGroup(owner, [member, agent])
    const { key } = await upload(owner, `video-${randomUUID()}`, 'video/mp4')
    const { r } = await callFor(owner, 'file_place_as', placeArgs(key, group, agent))
    expect((r as { created_by: string }[])[0]!.created_by).toBe(agent)
  })

  it('refuses what the account itself could not do: no seat, someone else\'s identity, someone else\'s upload', async () => {
    const group = await newGroup(owner, [member])
    const mine = await upload(outsider, `video-${randomUUID()}`, 'video/mp4')
    await asServiceRole()
    expect(await fails(CALL, [outsider, 'file_place_as', JSON.stringify(placeArgs(mine.key, group, outsider))])).toMatch(/is not a chat you are a member of \| hint: workspace_not_member/)
    const members = await upload(member, `video-${randomUUID()}`, 'video/mp4')
    await asServiceRole()
    expect(await fails(CALL, [member, 'file_place_as', JSON.stringify(placeArgs(members.key, group, owner))])).toMatch(/^Not allowed to act as /)
    await asServiceRole()
    expect(await fails(CALL, [owner, 'file_place_as', JSON.stringify(placeArgs(members.key, group, owner))])).toMatch(/of yours is waiting to be placed \| hint: attachment_upload_not_found/)
    // Control: the member's own upload, as the member, goes in.
    const { r } = await callFor(member, 'file_place_as', placeArgs(members.key, group, member))
    expect((r as { created_by: string }[])[0]!.created_by).toBe(member)
  })

  it('admits nothing but the upload and place calls, and no deleted or banned account', async () => {
    const group = await newGroup(owner, [member])
    await asServiceRole()
    expect(await fails(CALL, [member, 'file_replace_as', '{}'])).toMatch(/hint: file_transfer_denied/)
    await asServiceRole()
    expect(await fails(CALL, [member, 'send_message', '{}'])).toMatch(/hint: file_transfer_denied/)
    const { key } = await upload(member, `video-${randomUUID()}`, 'video/mp4')
    await asOwner()
    await database.query('UPDATE auth.users SET banned_until = now() + interval \'1 day\' WHERE id = $1', [member])
    await asServiceRole()
    expect(await fails(CALL, [member, 'file_place_as', JSON.stringify(placeArgs(key, group, member))])).toMatch(/cannot write files.*hint: file_transfer_denied/)
    await asOwner()
    await database.query('UPDATE auth.users SET banned_until = NULL, deleted_at = now() WHERE id = $1', [member])
    await asServiceRole()
    expect(await fails(CALL, [member, 'file_place_as', JSON.stringify(placeArgs(key, group, member))])).toMatch(/cannot write files/)
  })

  it('is the service role\'s only: a signed-in user or anon cannot call it', async () => {
    await asUser(member)
    expect(await fails(CALL, [member, 'file_place_as', '{}'])).toMatch(/permission denied/)
    await asOwner()
    await database.query('SET LOCAL role TO anon')
    expect(await fails(CALL, [member, 'file_place_as', '{}'])).toMatch(/permission denied/)
  })
})
