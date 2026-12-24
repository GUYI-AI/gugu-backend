// A declared send under a stored direct key (20261122100000), and a stored re-send restoring expired copies (20261122100500)
// and cancelling a release the collector has not reached (20261213060000): bytes this account already stores answer 'stored' (a receipt,
// no permit); the message is declared and committed under that key and finished as usual, pointing at the bytes already there.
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
    await db.query('INSERT INTO auth.users(id,aud,role,email,raw_app_meta_data,raw_user_meta_data,created_at,updated_at) VALUES($1,\'authenticated\',\'authenticated\',$2,\'{"provider":"email"}\',\'{}\',now(),now())', [id, id + '@stored-key.invalid'])
    await db.query("INSERT INTO identity.users(id,type,display_name) VALUES($1,'human',$1) ON CONFLICT (id) DO NOTHING", [id])
  }
  await db.query("INSERT INTO chat.chats(id,kind,name,creator_user_id) VALUES($1,'group','stored key',$2)", [group, owner])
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
/** A first send whose bytes landed: issue, register (as the attachments function does after HEAD), settled. */
async function stored(digest = sha(), account = owner) {
  const permit = await issue(digest, account)
  const blob = (await db.query('SELECT * FROM chat.file_blob_register($1,$2,$3,60,$4)', [account, permit.staging_key, digest, 'image/png'])).rows[0].blob_id as string
  await db.query('SELECT chat.file_managed_upload_registered($1,$2)', [permit.staging_key, account])
  return blob
}
const DECLARE = 'SELECT chat.attachment_declare($1,$2,$3,$4,NULL,NULL,$5) AS id'
async function declare(key: string, digest: string, keep: string | null = null, account = owner, bytes = 60) {
  await user(account)
  const id = (await db.query(DECLARE, [key, digest, bytes, 'image/png', keep])).rows[0].id as string
  await service()
  return id
}
async function commit(key: string, account = owner, name = 'photo.png') {
  const message = randomUUID()
  await user(account)
  await db.query('SELECT * FROM chat.attachment_commit(p_staging_key=>$1,p_message_id=>$2,p_chat_id=>$3,p_sender_user_id=>$4,p_file_name=>$5)',
    [key, message, group, account, name])
  await service()
  return message
}
/** finish for a key with no permit: the attachments function replays by the receipt (no sha, no size). */
const FINISH = 'SELECT chat.file_blob_settle($1,$2,$3,NULL,NULL,NULL) AS r'
async function finish(pending: string, upload = pending, account = owner) {
  return (await db.query(FINISH, [account, pending, upload])).rows[0].r
}
const messageBlob = async (message: string) => (await db.query(
  'SELECT COALESCE(m.file_blob_id,(SELECT w.blob_id FROM chat.workspace_items w WHERE w.id=m.file_item_id)) AS id FROM chat.messages m WHERE m.id=$1', [message])).rows[0].id
const blobCount = async (digest: string) => (await db.query(
  "SELECT count(*)::int AS n FROM chat.file_blobs WHERE sha256=$1 OR declared_sha256=$1", [digest])).rows[0].n

describe('a declared send under a stored key', () => {
  it('re-sending stored bytes: commit sends at once and finish answers ready, on the existing blob, with no new row', async () => {
    const digest = sha(), blob = await stored(digest)
    const again = await issue(digest)
    expect(again.status).toBe('stored')
    expect(await declare(again.staging_key, digest)).toBe(blob)
    const message = await commit(again.staging_key)
    expect(await messageBlob(message)).toBe(blob)
    expect(await finish(again.staging_key)).toEqual({ status: 'ready', blob_id: blob, created: false })
    // Idempotent: a repeated declaration and finish answer the same.
    expect(await declare(again.staging_key, digest)).toBe(blob)
    expect(await finish(again.staging_key)).toEqual({ status: 'ready', blob_id: blob, created: false })
    expect(await blobCount(digest)).toBe(1)
    expect((await db.query("SELECT state FROM chat.file_blobs WHERE id=$1", [blob])).rows[0].state).toBe('live')
  })

  it('finish before the declaration waits (upload_not_found), then succeeds once committed', async () => {
    const digest = sha(), blob = await stored(digest)
    const again = await issue(digest)
    await db.query('SAVEPOINT early')
    const early = await db.query(FINISH, [owner, again.staging_key, again.staging_key]).catch((e: pg.DatabaseError) => e)
    await db.query('ROLLBACK TO SAVEPOINT early')
    expect(early).toMatchObject({ code: 'GUP01', hint: 'attachment_upload_not_found' })
    await declare(again.staging_key, digest)
    await commit(again.staging_key)
    expect(await finish(again.staging_key)).toMatchObject({ status: 'ready', blob_id: blob })
  })

  it('records the declared keep; a repeat must declare the same', async () => {
    const digest = sha()
    await stored(digest)
    const again = await issue(digest)
    await declare(again.staging_key, digest, 'permanent')
    expect((await db.query('SELECT keep,declared_at IS NOT NULL AS declared FROM chat.file_blob_uploads WHERE staging_key=$1', [again.staging_key])).rows[0])
      .toEqual({ keep: 'permanent', declared: true })
    await user(owner)
    expect((await reject(DECLARE, [again.staging_key, digest, 60, 'image/png', 'temporary'])).hint).toBe('file_transfer_conflict')
  })

  it('refuses other content under a stored key', async () => {
    const digest = sha()
    await stored(digest)
    const again = await issue(digest)
    await user(owner)
    expect((await reject(DECLARE, [again.staging_key, sha(), 60, 'image/png', null])).hint).toBe('file_transfer_conflict')
    expect((await reject(DECLARE, [again.staging_key, digest, 61, 'image/png', null])).hint).toBe('file_transfer_conflict')
  })

  it('another account cannot declare or finish a stored key', async () => {
    const digest = sha()
    await stored(digest)
    const mine = await issue(digest)
    await user(other)
    expect((await reject(DECLARE, [mine.staging_key, digest, 60, 'image/png', null])).hint).toBe('attachment_upload_not_found')
    await service()
    expect((await reject(FINISH, [other, mine.staging_key, mine.staging_key])).hint).toBe('file_transfer_conflict')
    // Nor can it send it.
    await declare(mine.staging_key, digest)
    await user(other)
    expect((await reject('SELECT * FROM chat.attachment_commit(p_staging_key=>$1,p_message_id=>$2,p_chat_id=>$3,p_sender_user_id=>$4,p_file_name=>$5)',
      [mine.staging_key, randomUUID(), group, other, 'photo.png'])).hint).toBe('attachment_upload_not_found')
  })

  it('a declaration resumed under a stored key settles on the stored bytes', async () => {
    const digest = sha()
    // A declared send whose permit expired before its bytes arrived; the abandoned permit is cleaned up.
    const first = await issue(digest)
    const pendingBlob = await declare(first.staging_key, digest)
    const message = await commit(first.staging_key)
    await db.query("UPDATE chat.file_transfer_reservations SET release_at=now()-interval '1 second' WHERE id=$1", [first.id])
    expect((await db.query('SELECT * FROM chat.file_upload_cleanup_claim(50,true)')).rows.some(r => r.staging_key === first.staging_key)).toBe(true)
    await db.query("SELECT chat.file_upload_cleanup_done($1,'abandoned:object-deleted')", [first.staging_key])
    // Meanwhile another send stores the same bytes; the resumed sender's next ask answers stored.
    const blob = await stored(digest)
    const next = await issue(digest)
    expect(next.status).toBe('stored')
    expect(await finish(first.staging_key, next.staging_key)).toMatchObject({ status: 'ready', blob_id: blob })
    expect(await messageBlob(message)).toBe(blob)
    expect((await db.query('SELECT count(*)::int AS n FROM chat.file_blobs WHERE id=$1', [pendingBlob])).rows[0].n).toBe(0)
    expect(await blobCount(digest)).toBe(1)
    // Retried, the same.
    expect(await finish(first.staging_key, next.staging_key)).toMatchObject({ status: 'ready', blob_id: blob })
  })
})

describe('a text declaration resumed under a stored key', () => {
  it('settles with the stored receipt\'s text projection: its file becomes a document, as the first send did', async () => {
    const digest = sha(), document = { text: '# notes\n', content_type: 'text/markdown' }
    const first = await issue(digest, owner, 8)
    await declare(first.staging_key, digest, null, owner, 8)
    const message = await commit(first.staging_key, owner, 'notes.md')
    await db.query("UPDATE chat.file_transfer_reservations SET release_at=now()-interval '1 second' WHERE id=$1", [first.id])
    expect((await db.query('SELECT * FROM chat.file_upload_cleanup_claim(50,true)')).rows.some(r => r.staging_key === first.staging_key)).toBe(true)
    await db.query("SELECT chat.file_upload_cleanup_done($1,'abandoned:object-deleted')", [first.staging_key])
    // Meanwhile the same bytes are stored; the resumed sender's next ask answers stored, and the attachments function
    // classifies that receipt (classifyStored) before settling the declaration by it.
    const prior = await issue(digest, owner, 8)
    await db.query('SELECT * FROM chat.file_blob_register($1,$2,$3,8,$4)', [owner, prior.staging_key, digest, 'text/markdown'])
    await db.query('SELECT chat.file_managed_upload_registered($1,$2)', [prior.staging_key, owner])
    const next = await issue(digest, owner, 8)
    expect(next.status).toBe('stored')
    expect((await db.query('SELECT chat.file_stored_receipt_document($1,$2,$3) AS ok', [next.staging_key, owner, document])).rows[0].ok).toBe(true)
    expect(await finish(first.staging_key, next.staging_key)).toMatchObject({ status: 'ready' })
    expect((await db.query('SELECT w.kind,w.inline_text FROM chat.messages m JOIN chat.workspace_items w ON w.id=m.file_item_id WHERE m.id=$1', [message])).rows[0])
      .toEqual({ kind: 'document', inline_text: document.text })
  })
})

describe('a stored re-send of expired bytes', () => {
  it('brings the chat\'s expired copy back, as a registered upload does', async () => {
    const digest = sha(), first = await issue(digest)
    const blob = (await db.query('SELECT * FROM chat.file_blob_register($1,$2,$3,60,$4)', [owner, first.staging_key, digest, 'image/png'])).rows[0].blob_id as string
    await db.query('SELECT chat.file_managed_upload_registered($1,$2)', [first.staging_key, owner])
    const message = await commit(first.staging_key)
    const storage = (await db.query('SELECT id FROM chat.file_transfer_storage WHERE blob_id=$1', [blob])).rows[0].id as string
    const ref = async () => (await db.query('SELECT expired_at,expires_at FROM chat.file_transfer_storage_refs WHERE storage_id=$1 AND chat_id=$2', [storage, group])).rows[0]
    // Idle for longer than the large-file interval: the copy expires, its bytes are not collected yet.
    await db.query('UPDATE chat.file_transfer_storage_refs SET retention_started_at=now()-interval \'31 days\',last_download_at=NULL WHERE storage_id=$1 AND chat_id=$2', [storage, group])
    expect((await db.query('SELECT chat.file_transfer_expire(500) AS n')).rows[0].n).toBe(1)
    expect((await ref()).expired_at).not.toBeNull()
    const again = await issue(digest)
    expect(again.status).toBe('stored')
    expect(await ref()).toEqual({ expired_at: null, expires_at: null })
    await user(other)
    expect((await db.query('SELECT chat.file_transfer_download_as($1,$2,$3) AS r', [{ message_id: message }, other, randomUUID()])).rows[0].r.status).toBe('ready')
    await service()
  })
})

describe('a stored re-send of released bytes', () => {
  const storageOf = async (blob: string) => (await db.query('SELECT id FROM chat.file_transfer_storage WHERE blob_id=$1', [blob])).rows[0].id as string
  const refOf = async (storage: string) => (await db.query(
    'SELECT expired_at,expires_at FROM chat.file_transfer_storage_refs WHERE storage_id=$1 AND chat_id=$2', [storage, group])).rows[0]
  const itemOf = async (message: string) => (await db.query(
    'SELECT w.kind,w.blob_id FROM chat.messages m JOIN chat.workspace_items w ON w.id=m.file_item_id WHERE m.id=$1', [message])).rows[0]

  it('cancels a release that is due and not yet collected, so the new message keeps its copy', async () => {
    const digest = sha(), blob = await stored(digest)
    const storage = await storageOf(blob)
    // The uploader's release, or a document taking the copy's place, made earlier: due, expired by the next collector run.
    await db.query("UPDATE chat.file_transfer_storage_refs SET expires_at=now()-interval '1 minute' WHERE storage_id=$1 AND chat_id=$2", [storage, group])
    const again = await issue(digest)
    expect(again.status).toBe('stored')
    expect(await refOf(storage)).toEqual({ expired_at: null, expires_at: null })
    await declare(again.staging_key, digest)
    const message = await commit(again.staging_key)
    await db.query('SELECT chat.file_transfer_expire(500)')
    expect((await refOf(storage)).expired_at).toBeNull()
    await user(other)
    expect((await db.query('SELECT chat.file_transfer_download_as($1,$2,$3) AS r', [{ message_id: message }, other, randomUUID()])).rows[0].r.status).toBe('ready')
    await service()
  })

  it('leaves a release made in the same transaction (a declared send importing its document, then registering) as it is', async () => {
    const digest = sha(), blob = await stored(digest)
    const storage = await storageOf(blob)
    await db.query('UPDATE chat.file_transfer_storage_refs SET expires_at=now() WHERE storage_id=$1 AND chat_id=$2', [storage, group])
    await db.query('SELECT chat.file_storage_restore($1,$2)', [blob, group])
    expect((await refOf(storage)).expires_at).not.toBeNull()
  })

  it('leaves a later retention date as it is', async () => {
    const digest = sha(), blob = await stored(digest)
    const storage = await storageOf(blob)
    await db.query("UPDATE chat.file_transfer_storage_refs SET expires_at=now()+interval '7 days' WHERE storage_id=$1 AND chat_id=$2", [storage, group])
    const before = (await refOf(storage)).expires_at
    expect((await issue(digest)).status).toBe('stored')
    expect(await refOf(storage)).toEqual({ expired_at: null, expires_at: before })
  })

  it('the same text file sent twice is a document both times, as the attachments function classifies a stored receipt', async () => {
    const digest = sha(), document = { text: '# notes\n', content_type: 'text/markdown' }
    const first = await issue(digest, owner, 8)
    const blob = (await db.query('SELECT * FROM chat.file_blob_register($1,$2,$3,8,$4)', [owner, first.staging_key, digest, 'text/markdown'])).rows[0].blob_id as string
    await db.query('SELECT chat.file_managed_upload_registered($1,$2,$3)', [first.staging_key, owner, document])
    const one = await commit(first.staging_key, owner, 'notes.md')
    expect(await itemOf(one)).toEqual({ kind: 'document', blob_id: null })
    const again = await issue(digest, owner, 8)
    expect(again.status).toBe('stored')
    // What prepareCommit records for a declared stored key (classifyStored) before the declaration and commit.
    expect((await db.query('SELECT chat.file_stored_receipt_document($1,$2,$3) AS ok', [again.staging_key, owner, document])).rows[0].ok).toBe(true)
    await declare(again.staging_key, digest, null, owner, 8)
    const two = await commit(again.staging_key, owner, 'notes.md')
    expect(await itemOf(two)).toEqual({ kind: 'document', blob_id: null })
    expect(await finish(again.staging_key)).toMatchObject({ status: 'ready', blob_id: blob })
    // As after the first send: no file holds the bytes, so the upload copy stays released.
    expect((await refOf(await storageOf(blob))).expires_at).not.toBeNull()
  })
})

