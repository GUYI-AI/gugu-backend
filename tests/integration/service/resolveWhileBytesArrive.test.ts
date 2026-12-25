import { randomBytes, randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

// A read that overlaps the arrival of a file's bytes answers the file as it was (pending) or as it is (ready), never
// 'gone': clients read 'gone' as a deleted file, and a sender's own picture was drawn as deleted right after sending.
const url = process.env.GUGU_INTEGRATION_DATABASE_URL ?? ''
const settings = {
  inventory_ready: true, storage_global_bytes: 1e9, storage_account_bytes: 100000, storage_group_bytes: 100000,
  download_global_bytes: 1e9, download_account_bytes: 100000, download_group_bytes: 100000,
  upload_permit_seconds: 120, upload_edge_seconds: 400, upload_sign_seconds: 900, upload_inflight_seconds: 600, sign_window_seconds: 60, sign_account_count: 100, sign_group_count: 100, file_max_bytes: 10000,
}
let db: pg.Client, reader: pg.Client
const sender = randomUUID(), receiver = randomUUID(), group = randomUUID()
let limitsBefore: unknown

async function as(client: pg.Client, id: string) {
  await client.query('SET LOCAL ROLE authenticated')
  await client.query("SELECT set_config('request.jwt.claims',$1,true)", [JSON.stringify({ sub: id, role: 'authenticated' })])
}
async function transaction<T>(client: pg.Client, work: () => Promise<T>): Promise<T> {
  await client.query('BEGIN')
  try { const result = await work(); await client.query('COMMIT'); return result }
  catch (error) { await client.query('ROLLBACK'); throw error }
}
/** A message whose file is declared and not yet uploaded, committed. */
async function declaredSend() {
  const digest = randomBytes(32).toString('hex'), message = randomUUID()
  return transaction(db, async () => {
    await as(db, sender)
    const key = (await db.query('SELECT chat.file_managed_upload_as($1,$2,$3,$4) AS r', [randomUUID(), group, sender, 60])).rows[0].r.staging_key as string
    await db.query('SELECT chat.attachment_declare($1,$2,$3,$4,$5,$6,$7)', [key, digest, 60, 'image/png', 800, 600, null])
    const sent = (await db.query("SELECT file_item_id FROM chat.attachment_commit(p_staging_key=>$1,p_message_id=>$2,p_chat_id=>$3,p_sender_user_id=>$4,p_file_name=>'photo.png',p_to_user_ids=>'{}',p_is_whisper=>false)",
      [key, message, group, sender])).rows[0]
    return { key, digest, message, item: sent.file_item_id as string }
  })
}
/** The attachments function after it hashed the uploaded bytes. */
async function bytesArrive({ key, digest }: { key: string; digest: string }) {
  await transaction(db, async () => {
    await db.query('SELECT chat.file_blob_settle($1,$2,$3,$4,$5,$6,$7,$8,$9)', [sender, key, key, digest, 60, 'image/png', 4, 3, null])
    await db.query('SELECT chat.file_managed_upload_registered($1,$2,$3)', [key, sender, null])
  })
}
/** One read whose statement is already under way when the bytes arrive (pg_sleep holds it open after its snapshot). */
async function readAcross(sql: string, args: unknown[], actor: string, arrive: () => Promise<void>) {
  const read = transaction(reader, async () => { await as(reader, actor); return (await reader.query(sql, args)).rows[0].r })
  await delay(300)
  await arrive()
  return read
}

beforeAll(async () => {
  if (!['127.0.0.1', 'localhost', '[::1]'].includes(new URL(url).hostname)) throw Error('Attachment contracts require an isolated loopback database')
  db = new pg.Client({ connectionString: url }); await db.connect()
  reader = new pg.Client({ connectionString: url }); await reader.connect()
  for (const id of [sender, receiver]) await db.query("INSERT INTO auth.users(id,aud,role,email,raw_app_meta_data,raw_user_meta_data,created_at,updated_at) VALUES($1,'authenticated','authenticated',$2,'{\"provider\":\"email\"}','{}',now(),now())", [id, id + '@race.invalid'])
  for (const id of [sender, receiver]) await db.query("INSERT INTO identity.users(id,type,display_name) VALUES($1,'human',$1) ON CONFLICT (id) DO NOTHING", [id])
  await db.query("INSERT INTO chat.chats(id,kind,name,creator_user_id) VALUES($1,'group','read while bytes arrive',$2)", [group, sender])
  await db.query("INSERT INTO chat.chat_members(chat_id,user_id,role) VALUES($1,$2,'owner'),($1,$3,'member')", [group, sender, receiver])
  limitsBefore = (await db.query("SELECT settings FROM chat.file_transfer_limits WHERE scope='global' AND scope_id='*'")).rows[0]?.settings
  await db.query("INSERT INTO chat.file_transfer_limits(scope,scope_id,settings) VALUES('global','*',$1) ON CONFLICT(scope,scope_id) DO UPDATE SET settings=EXCLUDED.settings", [settings])
})
afterAll(async () => {
  // Every row here is committed (two connections read it), and quota contracts sum the whole database: take it all back.
  await db?.query('DELETE FROM chat.file_transfer_uploads WHERE reservation_id IN (SELECT id FROM chat.file_transfer_reservations WHERE account_id=$1)', [sender])
  await db?.query('DELETE FROM chat.file_transfer_reservations WHERE account_id=$1', [sender])
  await db?.query("DELETE FROM chat.workspace_items WHERE chat_id=$1 AND kind='file'", [group])
  await db?.query('DELETE FROM chat.file_transfer_storage WHERE owner_account=$1', [sender])
  await db?.query('DELETE FROM chat.chats WHERE id=$1', [group])
  await db?.query('DELETE FROM chat.file_blob_uploads WHERE blob_id IN (SELECT id FROM chat.file_blobs WHERE created_by=$1)', [sender])
  await db?.query('DELETE FROM chat.file_blobs WHERE created_by=$1', [sender])
  await db?.query('DELETE FROM auth.users WHERE id=ANY($1::uuid[])', [[sender, receiver]])
  if (limitsBefore) await db.query("UPDATE chat.file_transfer_limits SET settings=$1 WHERE scope='global' AND scope_id='*'", [limitsBefore])
  else await db.query("DELETE FROM chat.file_transfer_limits WHERE scope='global' AND scope_id='*'")
  await reader?.end(); await db?.end()
})

const ACROSS = 'FROM pg_sleep(1.5)'
describe('a file read while its bytes arrive', () => {
  for (const by of ['item_id', 'message_id'] as const) {
    for (const [who, actor] of [['its sender', sender], ['another member', receiver]] as const) {
      it(`resolve by ${by}, ${who}: pending or ready, never gone`, async () => {
        const send = await declaredSend()
        const ref = by === 'item_id' ? { item_id: send.item } : { message_id: send.message }
        const answer = await readAcross(`SELECT chat.file_resolve_as($1,$2) AS r ${ACROSS}`, [ref, actor], actor, () => bytesArrive(send))
        expect(answer).toMatchObject({ status: 'missing', code: 'object_not_found', upload: 'pending', item_id: send.item })
        const after = await readAcross('SELECT chat.file_resolve_as($1,$2) AS r', [ref, actor], actor, async () => {})
        expect(after).toMatchObject({ status: 'ready', sha256: send.digest })
      }, 20_000)
    }
  }
})
