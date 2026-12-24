// A download for an account, booked by a server holding the service key (chat.file_transfer_download_for,
// 20261219182000_service_signed_download): one stored object, charged to the named account exactly as that account's
// own download is, by the step the member's download uses (chat.file_transfer_issue_download).
import { randomUUID } from 'node:crypto'
import pg from 'pg'
import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from 'vitest'
import { rewindLaterReleases } from '../../support/opsRollback'
const url = process.env.GUGU_INTEGRATION_DATABASE_URL ?? ''
const settings = {
  inventory_ready: true,
  storage_global_bytes: 1000, storage_account_bytes: 800, storage_group_bytes: 700,
  download_global_bytes: 1000, download_account_bytes: 800, download_group_bytes: 700,
  upload_permit_seconds: 120, upload_edge_seconds: 400, upload_sign_seconds: 900, upload_inflight_seconds: 600,
  sign_window_seconds: 60, sign_account_count: 100, sign_group_count: 100, download_log_window_seconds: 3600,
  download_log_since: '2000-01-01T00:00:00Z', file_max_bytes: 600,
}
let db: pg.Client
let owner: string, reader: string, group: string, item: string, object: string
const FOR = 'SELECT chat.file_transfer_download_for($1,$2,$3,$4) AS r'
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
const downloadFor = async (account: string, id = randomUUID(), bucket = 'oss', name = object) =>
  (await db.query(FOR, [account, bucket, name, id])).rows[0].r
const usage = async (account: string) => Number((await db.query("SELECT chat.file_transfer_usage('download','account',$1) AS n", [account])).rows[0].n)
const reservations = async (account: string) => (await db.query(
  "SELECT id,kind,account_id,chat_id,subject,bytes::integer AS bytes,state FROM chat.file_transfer_reservations WHERE account_id=$1 ORDER BY created_at", [account])).rows
async function account() {
  const id = randomUUID()
  await db.query('INSERT INTO auth.users(id,aud,role,email,raw_app_meta_data,raw_user_meta_data,created_at,updated_at) VALUES($1,\'authenticated\',\'authenticated\',$2,\'{"provider":"email"}\',\'{}\',now(),now())', [id, id + '@service-download.invalid'])
  return id
}
beforeAll(async () => {
  if (!['localhost', '127.0.0.1', '[::1]'].includes(new URL(url).hostname)) throw new Error('Service download tests require a disposable loopback database')
  db = new pg.Client({ connectionString: url }); await db.connect()
})
afterAll(async () => { await db?.end() })
beforeEach(async () => {
  await db.query('BEGIN')
  owner = await account(); reader = await account(); group = randomUUID(); item = randomUUID()
  await db.query("INSERT INTO chat.chats(id,kind,name,creator_user_id) VALUES($1,'group','service download',$2)", [group, owner])
  await db.query("INSERT INTO chat.chat_members(chat_id,user_id,role) VALUES($1,$2,'owner')", [group, owner])
  // A stored managed object in bucket 'oss', shaped as file_blobs_oss_shape requires ('u/<account>/<sha256>').
  const sha = randomUUID().replaceAll('-', '').repeat(2)
  object = 'u/' + owner + '/' + sha
  const blob = (await db.query("INSERT INTO chat.file_blobs(bucket_id,object_name,sha256,size_bytes,content_type,created_by) VALUES('oss',$1,$2,60,'video/mp4',$3) RETURNING id",
    [object, sha, owner])).rows[0].id
  await db.query("INSERT INTO chat.workspace_items(id,chat_id,kind,filename,content_type,size_bytes,blob_id,created_by) VALUES($1,$2,'file','clip.mp4','video/mp4',60,$3,$4)",
    [item, group, blob, owner])
  await db.query("INSERT INTO chat.file_transfer_limits(scope,scope_id,settings) VALUES('global','*',$1) ON CONFLICT(scope,scope_id) DO UPDATE SET settings=EXCLUDED.settings",
    [{ ...settings, download_global_bytes: Number((await db.query("SELECT chat.file_transfer_usage('download','global','*') AS n")).rows[0].n) + 1000,
      storage_global_bytes: Number((await db.query("SELECT chat.file_transfer_usage('upload','global','*') AS n")).rows[0].n) + 1000 }])
})
afterEach(async () => { await db.query('ROLLBACK') })

it('books one issued download for the named account, with no conversation, and answers what the signer needs', async () => {
  const id = randomUUID()
  const before = await usage(reader)
  const row = await downloadFor(reader, id)
  const storage = (await db.query("SELECT id FROM chat.file_transfer_storage WHERE bucket_id='oss' AND object_name=$1", [object])).rows[0].id
  expect(row).toMatchObject({ status: 'ready', bucket_id: 'oss', object_name: object, download_id: id, size_bytes: 60, content_type: 'video/mp4', storage_id: storage })
  expect(Date.parse(row.expires_at) - Date.parse(row.signed_at)).toBe(60000)
  expect(await reservations(reader)).toEqual([{ id, kind: 'download', account_id: reader, chat_id: null, subject: 'object:' + storage, bytes: 60, state: 'issued' }])
  expect(await usage(reader)).toBe(before + 60)
  // The object's owner and its conversation pay nothing for it.
  expect(await reservations(owner)).toEqual([])
  // The same request id is the same capability: no second booking.
  expect((await downloadFor(reader, id)).download_id).toBe(id)
  expect(await reservations(reader)).toHaveLength(1)
  expect(await usage(reader)).toBe(before + 60)
})

it('tracks a stored blob nothing has tracked yet, as a member\'s first download does', async () => {
  const sha = randomUUID().replaceAll('-', '').repeat(2), name = 'u/' + owner + '/' + sha
  await db.query("INSERT INTO chat.file_blobs(bucket_id,object_name,sha256,size_bytes,content_type,created_by) VALUES('oss',$1,$2,40,'application/octet-stream',$3)", [name, sha, owner])
  expect((await db.query('SELECT count(*)::integer AS n FROM chat.file_transfer_storage WHERE object_name=$1', [name])).rows[0].n).toBe(0)
  const row = await downloadFor(reader, randomUUID(), 'oss', name)
  expect(row).toMatchObject({ status: 'ready', bucket_id: 'oss', object_name: name, size_bytes: 40, content_type: 'application/octet-stream' })
  expect((await db.query('SELECT owner_account,size_bytes::integer AS size,state FROM chat.file_transfer_storage WHERE object_name=$1', [name])).rows)
    .toEqual([{ owner_account: owner, size: 40, state: 'ready' }])
  expect((await db.query('SELECT count(*)::integer AS n FROM chat.file_transfer_storage_refs WHERE storage_id=$1', [row.storage_id])).rows[0].n).toBe(0)
})

it('is the service role\'s alone: signed-in and anonymous callers are refused, and nobody calls the shared step', async () => {
  await user(reader)
  expect((await reject(FOR, [reader, 'oss', object, randomUUID()])).code).toBe('42501')
  await service()
  await db.query('SET LOCAL ROLE anon')
  expect((await reject(FOR, [reader, 'oss', object, randomUUID()])).code).toBe('42501')
  await service()
  const step = 'SELECT chat.file_transfer_issue_download($1,$2,$2,NULL,$3,$4,NULL)'
  for (const role of ['authenticated', 'anon', 'service_role']) {
    await db.query(`SET LOCAL ROLE ${role}`)
    expect((await reject(step, [randomUUID(), reader, 'oss', object])).code, role).toBe('42501')
    await service()
  }
  const grants = (await db.query(`SELECT p.proname, r.rolname FROM pg_proc p CROSS JOIN pg_roles r
    WHERE p.oid IN ('chat.file_transfer_download_for(text,text,text,uuid)'::regprocedure, 'chat.file_transfer_issue_download(uuid,text,text,text,text,text,bigint)'::regprocedure)
      AND r.rolname IN ('anon','authenticated','service_role') AND has_function_privilege(r.oid, p.oid, 'EXECUTE') ORDER BY 1,2`)).rows
  expect(grants).toEqual([{ proname: 'file_transfer_download_for', rolname: 'service_role' }])
  expect(await reservations(reader)).toEqual([])
})

it('over quota is refused as the account\'s own download is, and books nothing', async () => {
  await db.query("INSERT INTO chat.file_transfer_limits VALUES('account',$1,$2,now())", [owner, { download_account_bytes: 59 }])
  await user(owner)
  const own = await reject('SELECT chat.file_transfer_download_as($1,$2,$3) AS r', [{ item_id: item }, owner, randomUUID()])
  await service()
  const forAccount = await reject(FOR, [owner, 'oss', object, randomUUID()])
  expect(own.hint).toBe('file_transfer_account_download_full')
  expect({ message: forAccount.message, hint: forAccount.hint, code: forAccount.code }).toEqual({ message: own.message, hint: own.hint, code: own.code })
  // The global budget and the signature rate refuse it the same way too.
  await db.query("DELETE FROM chat.file_transfer_limits WHERE scope='account' AND scope_id=$1", [owner])
  await db.query("UPDATE chat.file_transfer_limits SET settings=settings||'{\"sign_account_count\":0}' WHERE scope='global'")
  expect((await reject(FOR, [owner, 'oss', object, randomUUID()])).hint).toBe('file_transfer_rate_limited')
  await db.query("UPDATE chat.file_transfer_limits SET settings=settings||jsonb_build_object('sign_account_count',100,'download_global_bytes',chat.file_transfer_usage('download','global','*')+59) WHERE scope='global'")
  expect((await reject(FOR, [owner, 'oss', object, randomUUID()])).hint).toBe('file_transfer_global_download_full')
  expect(await reservations(owner)).toEqual([])
})

it('refuses an object it does not store, and an account that cannot download', async () => {
  for (const [bucket, name] of [['oss', object + 'x'], ['workspace', object], ['pending', object]]) {
    expect((await reject(FOR, [reader, bucket, name, randomUUID()])).hint, bucket + '/' + name).toBe('file_transfer_not_found')
  }
  // Tracked, then gone: no bytes to sign.
  await downloadFor(reader)
  await db.query("UPDATE chat.file_transfer_storage SET state='gone' WHERE bucket_id='oss' AND object_name=$1", [object])
  expect((await reject(FOR, [reader, 'oss', object, randomUUID()])).hint).toBe('file_transfer_not_found')
  await db.query("UPDATE chat.file_transfer_storage SET state='ready' WHERE bucket_id='oss' AND object_name=$1", [object])
  const banned = await account(), deleted = await account()
  await db.query("UPDATE auth.users SET banned_until=now()+interval '1 day' WHERE id=$1", [banned])
  await db.query('UPDATE auth.users SET deleted_at=now() WHERE id=$1', [deleted])
  for (const who of [randomUUID(), 'not-an-account', banned, deleted]) {
    expect((await reject(FOR, [who, 'oss', object, randomUUID()])).hint, who).toBe('file_transfer_denied')
  }
  expect((await db.query('SELECT count(*)::integer AS n FROM chat.file_transfer_reservations WHERE account_id=ANY($1)', [[banned, deleted]])).rows[0].n).toBe(0)
})

it('refuses an object whose every conversation copy expired, and books nothing', async () => {
  await user(owner)
  await db.query('SELECT chat.file_transfer_download_as($1,$2,$3) AS r', [{ item_id: item }, owner, randomUUID()])
  await service()
  await db.query(`UPDATE chat.file_transfer_storage_refs SET expired_at=now() WHERE storage_id=
    (SELECT id FROM chat.file_transfer_storage WHERE bucket_id='oss' AND object_name=$1)`, [object])
  expect((await reject(FOR, [reader, 'oss', object, randomUUID()])).hint).toBe('file_transfer_expired')
  expect(await reservations(reader)).toEqual([])
})

it('a provider record of the link is imported and debits the named account', async () => {
  const row = await downloadFor(reader)
  const before = await usage(reader)
  const at = (await db.query('SELECT now() AS at')).rows[0].at.toISOString()
  const event = { event_id: 'cdn:' + randomUUID().replaceAll('-', ''), download_id: row.download_id, bytes: 75, observed_at: at, object_name: object }
  await db.query('SET LOCAL ROLE service_role')
  expect((await db.query('SELECT chat.file_transfer_import($1) AS r', [JSON.stringify([event])])).rows[0].r).toEqual({ imported: 1, duplicates: 0 })
  await service()
  expect((await db.query('SELECT account_id,state,actual_bytes::integer AS actual FROM chat.file_transfer_reservations WHERE id=$1', [row.download_id])).rows[0])
    .toEqual({ account_id: reader, state: 'issued', actual: 75 })
  expect((await db.query('SELECT reservation_id,bytes::integer AS bytes FROM chat.file_transfer_observations WHERE event_id=$1', [event.event_id])).rows)
    .toEqual([{ reservation_id: row.download_id, bytes: 75 }])
  // The observed bytes above the 60 held are the account's.
  expect(await usage(reader)).toBe(before + 15)
})

it('the member\'s own download answers as before: the same row, booked to the signed-in account in its conversation', async () => {
  const id = randomUUID()
  await user(owner)
  const row = (await db.query('SELECT chat.file_transfer_download_as($1,$2,$3) AS r', [{ item_id: item }, owner, id])).rows[0].r
  await service()
  const storage = (await db.query("SELECT id FROM chat.file_transfer_storage WHERE bucket_id='oss' AND object_name=$1", [object])).rows[0].id
  expect(row).toMatchObject({ status: 'ready', item_id: item, chat_id: group, bucket_id: 'oss', object_name: object, size_bytes: 60,
    storage_id: storage, download_id: id })
  expect(Date.parse(row.expires_at) - Date.parse(row.signed_at)).toBe(60000)
  expect(await reservations(owner)).toEqual([{ id, kind: 'download', account_id: owner, chat_id: group, subject: 'object:' + storage, bytes: 60, state: 'issued' }])
  expect((await db.query('SELECT chat_id,account_id,(last_download_at IS NOT NULL) AS active FROM chat.file_transfer_storage_refs WHERE storage_id=$1', [storage])).rows)
    .toEqual([{ chat_id: group, account_id: owner, active: true }])
})

it('the rollback takes away the download for an account and gives the member\'s download its inline step back', async () => {
  await rewindLaterReleases(db, { through: 'rollback-service-signed-download.sql' })
  expect((await db.query(`SELECT to_regprocedure('chat.file_transfer_download_for(text,text,text,uuid)') AS f,
    to_regprocedure('chat.file_transfer_issue_download(uuid,text,text,text,text,text,bigint)') AS s`)).rows[0]).toEqual({ f: null, s: null })
  const id = randomUUID()
  await user(owner)
  const row = (await db.query('SELECT chat.file_transfer_download_as($1,$2,$3) AS r', [{ item_id: item }, owner, id])).rows[0].r
  await service()
  expect(row).toMatchObject({ status: 'ready', object_name: object, size_bytes: 60, download_id: id })
  expect(await reservations(owner)).toMatchObject([{ id, account_id: owner, chat_id: group, state: 'issued' }])
})
