import { randomUUID } from 'node:crypto'
import { Client } from 'pg'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'

let db: Client
let owner: string, reader: string, other: string, group: string, topic: string, device: string
const sha = 'ac'.repeat(32)
const type = 'application/octet-stream'

beforeAll(async () => {
  const url = new URL(process.env.GUGU_INTEGRATION_DATABASE_URL ?? '')
  if (!['postgres:', 'postgresql:'].includes(url.protocol) || !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)
    || url.searchParams.getAll('host').some(host => !host.startsWith('/'))) {
    throw new Error('managedGroupFiles requires a disposable loopback database')
  }
  db = new Client({ connectionString: url.href })
  await db.connect()
})
afterAll(async () => { await db?.end() })

async function caller(id = owner) {
  await db.query('SET LOCAL ROLE authenticated')
  await db.query("SELECT set_config('request.jwt.claims',$1,true)", [JSON.stringify({ sub: id, role: 'authenticated' })])
}
async function service() { await db.query('RESET ROLE') }

beforeEach(async () => {
  await db.query('BEGIN')
  ;[owner, reader, other, group, topic, device] = Array.from({ length: 6 }, () => randomUUID())
  for (const id of [owner, reader, other]) {
    await db.query(`INSERT INTO auth.users(id,aud,role,email,raw_app_meta_data,raw_user_meta_data,created_at,updated_at)
      VALUES($1,'authenticated','authenticated',$2,'{}','{}',now(),now())`, [id, id + '@managed-files.invalid'])
  }
  await db.query(`INSERT INTO chat.chats(id,kind,name,creator_user_id) VALUES ($1,'group','Files',$2)`, [group, owner])
  await db.query(`INSERT INTO chat.chat_members(chat_id,user_id,role) VALUES($1,$2,'owner'),($1,$3,'member')`, [group, owner, reader])
  await db.query(`INSERT INTO chat.chats(id,kind,name,creator_user_id,source_chat_id)
    VALUES ($1,'topic','Source files',$2,$3)`, [topic, owner, group])
  await db.query(`INSERT INTO chat.chat_members(chat_id,user_id) VALUES($1,$2)`, [topic, owner])
  await db.query(`INSERT INTO identity.gugu_devices(device_id,user_id,label,hostname,platform,machine_id)
    VALUES($1,$2,'File device','fixture','linux',$3)`, [device, owner, randomUUID()])
  const baseline = Number((await db.query("SELECT chat.file_transfer_usage('upload','global','*') AS n")).rows[0].n)
  await db.query(`INSERT INTO chat.file_transfer_limits(scope,scope_id,settings) VALUES('global','*',$1)
    ON CONFLICT(scope,scope_id) DO UPDATE SET settings=EXCLUDED.settings`,
    [{ inventory_ready: true, storage_global_bytes: baseline + 10000, storage_account_bytes: 10000,
      storage_group_bytes: 10000, download_global_bytes: 10000, download_account_bytes: 10000,
      download_group_bytes: 10000, upload_permit_seconds: 120, upload_edge_seconds: 400,
      upload_sign_seconds: 900, upload_inflight_seconds: 600, sign_window_seconds: 60,
      sign_account_count: 100, sign_group_count: 100, file_max_bytes: 1000 }])
})
afterEach(async () => { await db.query('ROLLBACK') })

async function requireCopies() {
  await service()
  await db.query(`CREATE OR REPLACE FUNCTION managed_runtime.requires_storage(p_chat text) RETURNS boolean
    LANGUAGE sql STABLE SET search_path='' AS $$ SELECT p_chat='${group}' $$`)
  await caller()
}
async function denied(work: () => Promise<unknown>, reason?: string) {
  await db.query('SAVEPOINT refused')
  try { await expect(work()).rejects.toThrow(reason) }
  finally { await db.query('ROLLBACK TO SAVEPOINT refused') }
}
const publish = (id: string, room = group, filename = 'report.bin') => db.query(
  `SELECT chat.file_device_publish($1,$2,$3,'exports/report.bin',$4,123,$5,$6,NULL,NULL,NULL,'device-store')`,
  [id, room, device, sha, filename, type])
const list = (after: string | null = null, limit = 100) =>
  db.query('SELECT * FROM chat.my_device_group_files($1,$2)', [after, limit]).then(x => x.rows)
async function register(sender = owner, digest = sha) {
  await caller(sender)
  const key = (await db.query('SELECT chat.file_managed_upload_as($1,$2,$3,$4) AS r',
    [randomUUID(), group, sender, 123])).rows[0].r.staging_key
  await service()
  await db.query('SELECT * FROM chat.file_blob_register($1,$2,$3,$4,$5)', [sender, key, digest, 123, type])
  await db.query('SELECT chat.file_managed_upload_registered($1,$2,NULL)', [key, sender])
  await caller(sender)
  return key
}
const settle = (id: string, key: string) => db.query('SELECT chat.file_device_upload_settle($1,$2) AS r', [id, key])

describe('Managed source-group storage', () => {
  it('defaults off, applies the source decision in a topic, and hides the policy from unrelated identities', async () => {
    await caller()
    expect((await db.query('SELECT chat.file_storage_required($1) AS required', [group])).rows[0].required).toBe(false)
    await requireCopies()
    for (const room of [group, topic]) {
      expect((await db.query('SELECT chat.file_storage_required($1) AS required', [room])).rows[0].required).toBe(true)
    }
    await denied(() => db.query('SELECT managed_runtime.pending_group_files($1)', [reader]), 'permission denied')
    await caller(other)
    await denied(() => db.query('SELECT chat.file_storage_required($1)', [group]))
    await denied(() => db.query('SELECT chat.file_storage_required($1,$2)', [topic, owner]), 'managed_file_access_denied')
  })

  it('rejects new local publications, topic publications and re-sends of an existing local reference', async () => {
    const old = randomUUID()
    await caller()
    await publish(old)
    await requireCopies()
    for (const room of [group, topic]) {
      await denied(() => publish(randomUUID(), room, 'new.bin'), 'managed_storage_required')
    }
    await denied(() => db.query(`SELECT * FROM chat.attachment_share(
      p_item_id=>$1,p_message_id=>$2,p_chat_id=>$3,p_sender_user_id=>$4)`, [old, randomUUID(), group, owner]),
      'managed_storage_required')
    await service()
    expect((await db.query("SELECT id FROM chat.workspace_items WHERE chat_id=$1 AND kind='file'", [group])).rows)
      .toEqual([{ id: old }])
    expect((await db.query('SELECT id FROM chat.messages WHERE file_item_id=$1', [old])).rows).toEqual([])
  })

  it('stores a normal upload and resolves it for a different member when the holding device is offline', async () => {
    await requireCopies()
    const key = await register()
    const placed = (await db.query("SELECT * FROM chat.file_place_as($1,$2,$3,'shared.bin')", [key, group, owner])).rows[0]
    await service()
    await db.query("UPDATE identity.gugu_devices SET status='offline' WHERE device_id=$1", [device])
    await caller(reader)
    expect((await db.query('SELECT chat.file_resolve_as($1,$2) AS r', [{ item_id: placed.id }, reader])).rows[0].r)
      .toMatchObject({ status: 'ready', source: 'managed-object' })
  })

  it('pages only the holder’s published files and refuses a reader-triggered automatic upload', async () => {
    const ids = [randomUUID(), randomUUID()].sort()
    await caller()
    await publish(ids[0])
    await publish(ids[1], group, 'second.bin')
    expect(await list()).toEqual([])
    await requireCopies()
    const first = await list(null, 1)
    expect(first).toEqual([{ item_id: ids[0], chat_id: group, filename: 'report.bin', device_id: device,
      size_bytes: '123', sha256: sha, updated_at: expect.any(Date) }])
    expect((await list(ids[0], 1)).map(r => r.item_id)).toEqual([ids[1]])
    await denied(() => list(null, 101), 'managed_invalid_page_size')
    await caller(reader)
    expect(await list()).toEqual([])
    await denied(() => db.query('SELECT chat.file_upload_request($1,$2)', [{ item_id: ids[0] }, reader]),
      'managed_file_holder_required')
    await service()
    expect((await db.query('SELECT 1 FROM chat.file_upload_requests WHERE item_id=$1', [ids[0]])).rows).toEqual([])
  })

  it('uses the original scope and hash checks, and removes only a settled item from the list', async () => {
    const item = randomUUID()
    await caller()
    await publish(item)
    await requireCopies()
    const otherKey = await register(reader)
    await denied(() => settle(item, otherKey))
    const wrong = await register(owner, 'bd'.repeat(32))
    await denied(() => settle(item, wrong))
    expect(await list()).toHaveLength(1)
    const key = await register()
    expect((await settle(item, key)).rows[0].r.status).toBe('stored')
    expect((await settle(item, key)).rows[0].r.status).toBe('stored')
    expect(await list()).toEqual([])
  })

  it('denies a disabled uploader even with an unexpired, previously accepted staging key', async () => {
    const item = randomUUID()
    await caller()
    await publish(item)
    await requireCopies()
    const key = await register()
    await service()
    await db.query("UPDATE auth.users SET banned_until=now()+interval '1 day' WHERE id=$1", [owner])
    await caller()
    await denied(() => list(), 'managed_file_access_denied')
    await denied(() => settle(item, key))
    await service()
    expect((await db.query('SELECT host_device_id,blob_id FROM chat.workspace_items WHERE id=$1', [item])).rows)
      .toEqual([{ host_device_id: device, blob_id: null }])
  })
})
