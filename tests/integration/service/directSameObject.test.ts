// The same bytes asked for again while their direct upload is open: each request uploads them itself, to the same object
// (20261123030000; before it a later request answered 'stored' and waited for the earlier permit, 20261122130000).
import { randomBytes, randomUUID } from 'node:crypto'
import pg from 'pg'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { BEGIN_READING_REVISIONS } from '../../support/revisionTransaction'

const url = process.env.GUGU_INTEGRATION_DATABASE_URL ?? ''
const settings = {
  inventory_ready: true,
  storage_global_bytes: 100000, storage_account_bytes: 100000, storage_group_bytes: 100000,
  download_global_bytes: 100000, download_account_bytes: 100000, download_group_bytes: 100000,
  upload_permit_seconds: 120, upload_edge_seconds: 400, upload_sign_seconds: 900, upload_inflight_seconds: 600,
  sign_window_seconds: 60, sign_account_count: 100, sign_group_count: 100, file_max_bytes: 1000,
  large_file_bytes: 50, large_file_idle_seconds: 30 * 86400, storage_warning_percent: 80,
}
let db: pg.Client
let owner: string, other: string, group: string
async function user(id: string) {
  await db.query('SET LOCAL ROLE authenticated')
  await db.query("SELECT set_config('request.jwt.claims',$1,true)", [JSON.stringify({ sub: id, role: 'authenticated' })])
}
async function service() { await db.query('RESET ROLE') }
async function reject(sql: string, args: unknown[] = []) {
  await db.query('SAVEPOINT denied')
  try { await db.query(sql, args) } catch (e) {
    await db.query('ROLLBACK TO SAVEPOINT denied')
    return e as pg.DatabaseError
  }
  throw new Error('Expected rejection: ' + sql)
}
beforeAll(async () => {
  if (!['localhost', '127.0.0.1', '[::1]'].includes(new URL(url).hostname)) throw new Error('File policy tests require a disposable loopback database')
  db = new pg.Client({ connectionString: url }); await db.connect()
})
afterAll(async () => { await db?.end() })
beforeEach(async () => {
  await db.query(BEGIN_READING_REVISIONS)
  owner = randomUUID(); other = randomUUID(); group = randomUUID()
  for (const id of [owner, other]) {
    await db.query('INSERT INTO auth.users(id,aud,role,email,raw_app_meta_data,raw_user_meta_data,created_at,updated_at) VALUES($1,\'authenticated\',\'authenticated\',$2,\'{"provider":"email"}\',\'{}\',now(),now())', [id, id + '@same-object.invalid'])
    await db.query("INSERT INTO identity.users(id,type,display_name) VALUES($1,'human',$1) ON CONFLICT (id) DO NOTHING", [id])
  }
  await db.query("INSERT INTO chat.chats(id,kind,name,creator_user_id) VALUES($1,'group','same object',$2)", [group, owner])
  await db.query("INSERT INTO chat.chat_members(chat_id,user_id,role) VALUES($1,$2,'owner'),($1,$3,'member')", [group, owner, other])
  const global = Number((await db.query("SELECT chat.file_transfer_usage('upload','global','*') AS n")).rows[0].n)
  await db.query("INSERT INTO chat.file_transfer_limits(scope,scope_id,settings) VALUES('global','*',$1) ON CONFLICT(scope,scope_id) DO UPDATE SET settings=EXCLUDED.settings", [{ ...settings, storage_global_bytes: global + settings.storage_global_bytes }])
})
afterEach(async () => { await db.query('ROLLBACK') })

const sha = () => randomBytes(32).toString('hex')
async function issue(digest: string, account = owner, bytes = 60) {
  const id = randomUUID()
  await user(account)
  const r = (await db.query('SELECT chat.file_managed_upload_direct_as($1,$2,$3,$4,$5,$6) AS r', [id, group, account, bytes, 'image/png', digest])).rows[0].r
  await service()
  return { ...r, id } as { status: 'stored' | 'upload'; staging_key: string; id: string }
}
const DECLARE = 'SELECT chat.attachment_declare($1,$2,$3,$4,NULL,NULL,NULL) AS id'
async function declare(key: string, digest: string) {
  await user(owner)
  const id = (await db.query(DECLARE, [key, digest, 60, 'image/png'])).rows[0].id as string
  await service()
  return id
}
const COMMIT = `SELECT * FROM chat.attachment_commit(p_staging_key=>$1,p_message_id=>$2,p_chat_id=>$3,p_sender_user_id=>$4,p_file_name=>$5,
  p_send_group_id=>$6,p_send_group_size=>$7)`
async function commit(key: string, sendGroup: string | null = null) {
  const message = randomUUID()
  await user(owner)
  await db.query(COMMIT, [key, message, group, owner, 'photo.png', sendGroup, sendGroup ? 2 : null])
  await service()
  return message
}
/** finish once the attachments function found the bytes at the object (HEAD, declared size). */
async function finish(key: string, digest: string) {
  return (await db.query('SELECT chat.file_blob_settle($1,$2,$2,$3,60,$4) AS r', [owner, key, digest, 'image/png'])).rows[0].r
}
const messageBlob = async (message: string) => (await db.query(
  'SELECT COALESCE(m.file_blob_id,(SELECT w.blob_id FROM chat.workspace_items w WHERE w.id=m.file_item_id)) AS id FROM chat.messages m WHERE m.id=$1', [message])).rows[0].id
const objects = async (digest: string) => (await db.query("SELECT count(*)::int AS n FROM chat.file_blobs WHERE bucket_id='oss' AND sha256=$1", [digest])).rows[0].n
const reservations = async (ids: string[]) => (await db.query('SELECT state FROM chat.file_transfer_reservations WHERE id=ANY($1) ORDER BY state', [ids])).rows.map(r => r.state)

describe('the same bytes asked for twice while the first upload is open', () => {
  it('budgets a large direct upload once, leaving small permits and cleanup grace alone', async () => {
    // Only metadata is reserved; this test does not allocate or send the file.
    const bytes = 193 * 1024 * 1024, digest = sha(), id = randomUUID()
    await db.query("UPDATE chat.file_transfer_limits SET settings=settings || $1::jsonb WHERE scope='global' AND scope_id='*'",
      [{ upload_permit_seconds: 300, file_max_bytes: bytes, storage_global_bytes: 1e12, storage_account_bytes: 1e12, storage_group_bytes: 1e12 }])
    const small = await issue(sha())
    await user(owner)
    const request = async () => (await db.query("SELECT chat.file_managed_upload_direct_as($1,$2,$3,$4,'application/octet-stream',$5) AS r",
      [id, group, owner, bytes, digest])).rows[0].r
    const first = await request()
    expect(await request()).toEqual(first)
    expect(Date.parse(first.expires_at) - Date.parse(first.signed_at)).toBe(1_604_000)
    await service()
    const rows = (await db.query(`SELECT extract(epoch from expires_at-created_at)::int AS lifetime,
      extract(epoch from release_at-expires_at)::int AS grace FROM chat.file_transfer_reservations
      WHERE id IN ($1,$2) ORDER BY bytes`, [small.id, id])).rows
    expect(rows).toEqual([{ lifetime: 300, grace: 1900 }, { lifetime: 1604, grace: 1900 }])
  })

  it('rounds transfer time up to a second and caps only the size allowance', async () => {
    const lifetime = async (bytes: number) => {
      const { id } = await issue(sha(), owner, bytes)
      return (await db.query('SELECT extract(epoch from expires_at-created_at)::int AS seconds FROM chat.file_transfer_reservations WHERE id=$1', [id])).rows[0].seconds
    }
    await db.query("UPDATE chat.file_transfer_limits SET settings=settings || $1::jsonb WHERE scope='global' AND scope_id='*'",
      [{ upload_permit_seconds: 300, file_max_bytes: 2 ** 30, storage_global_bytes: 1e12, storage_account_bytes: 1e12, storage_group_bytes: 1e12 }])
    for (const [size, seconds] of [[30 * 2 ** 20, 300], [30 * 2 ** 20 + 1, 301], [935723008, 7199], [935723009, 7200], [2 ** 30, 7200]]) {
      expect(await lifetime(size)).toBe(seconds)
    }
    await db.query("UPDATE chat.file_transfer_limits SET settings=settings || $1::jsonb WHERE scope='global' AND scope_id='*'",
      [{ upload_permit_seconds: 8000 }])
    expect(await lifetime(2 ** 30)).toBe(8000)
  })

  it('one send carrying the same file twice: both upload the same object, the send commits, both finish on one blob', async () => {
    const digest = sha()
    const first = await issue(digest)
    expect(first.status).toBe('upload')
    const second = await issue(digest)
    expect(second).toMatchObject({ status: 'upload', staging_key: 'direct/' + owner + '/' + second.id, object_key: 'u/' + owner + '/' + digest })
    await declare(first.staging_key, digest)
    await declare(second.staging_key, digest)
    const send = randomUUID()
    const [a, b] = [await commit(first.staging_key, send), await commit(second.staging_key, send)]
    // Either finish may come first: the object is the same.
    const late = await finish(second.staging_key, digest)
    expect(late).toMatchObject({ status: 'ready', created: true })
    expect(await finish(first.staging_key, digest)).toMatchObject({ status: 'ready', blob_id: late.blob_id, created: false })
    expect([await messageBlob(a), await messageBlob(b)]).toEqual([late.blob_id, late.blob_id])
    expect(await objects(digest)).toBe(1)
    expect(await reservations([first.id, second.id])).toEqual(['settled', 'settled'])
  })

  it('two messages with the same bytes (an outbox, or two devices of the account): both send, in either finish order', async () => {
    const digest = sha()
    const first = await issue(digest), second = await issue(digest)
    expect(second.status).toBe('upload')
    await declare(second.staging_key, digest)
    const b = await commit(second.staging_key)
    await declare(first.staging_key, digest)
    const a = await commit(first.staging_key)
    const ready = await finish(first.staging_key, digest)
    expect(await finish(second.staging_key, digest)).toMatchObject({ status: 'ready', blob_id: ready.blob_id })
    expect([await messageBlob(a), await messageBlob(b)]).toEqual([ready.blob_id, ready.blob_id])
    expect(await objects(digest)).toBe(1)
  })

  it('an earlier upload the store refused never holds a later one: it has its own form and nothing to wait for', async () => {
    const digest = sha()
    const refused = await issue(digest)
    // The earlier permit stays open (its upload was refused and nobody released it); the later request is issued after it.
    await db.query("UPDATE chat.file_transfer_reservations SET created_at=created_at-interval '1 second' WHERE id=$1", [refused.id])
    const later = await issue(digest)
    expect(later).toMatchObject({ status: 'upload', object_key: 'u/' + owner + '/' + digest, max_bytes: 60 })
    // What the attachments function reads before its HEAD names no other permit to wait for: missing bytes are upload_missing.
    const permit = (await db.query('SELECT chat.file_managed_upload_for($1,$2) AS r', [later.staging_key, owner])).rows[0].r
    expect(permit).not.toHaveProperty('joined_until')
    // Its own upload lands and registers; the refused permit later finds the same object registered.
    await declare(later.staging_key, digest)
    const message = await commit(later.staging_key)
    const ready = await finish(later.staging_key, digest)
    expect(ready).toMatchObject({ status: 'ready', created: true })
    expect(await messageBlob(message)).toBe(ready.blob_id)
  })

  it('a permit past its release (its object may be in the GC) still answers upload_in_progress at issue', async () => {
    const digest = sha()
    const first = await issue(digest)
    await db.query("UPDATE chat.file_transfer_reservations SET release_at=now()-interval '1 second' WHERE id=$1", [first.id])
    await user(owner)
    const denied = await reject('SELECT chat.file_managed_upload_direct_as($1,$2,$3,$4,$5,$6)', [randomUUID(), group, owner, 60, 'image/png', digest])
    await service()
    expect(denied.hint).toBe('file_transfer_upload_in_progress')
  })

  it('another account uploads its own object', async () => {
    const digest = sha()
    await issue(digest)
    expect(await issue(digest, other)).toMatchObject({ status: 'upload', object_key: 'u/' + other + '/' + digest })
  })
})
