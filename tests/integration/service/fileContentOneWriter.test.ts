import { randomUUID } from 'node:crypto'
import pg from 'pg'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { registeredUpload } from '../../support/registeredUpload'

/**
 * 20261220130000: new content for a file the chat already has is written by chat.file_content_put, whether it is an
 * upload (chat.file_replace_as) or a revision a device keeps (file_private.publish_revision), with one check that the
 * writer read the content it replaces.
 */
const url = process.env.GUGU_INTEGRATION_DATABASE_URL ?? ''
let db: pg.Client, owner: string, group: string, device: string, item: string
const type = 'application/pdf'
const PUBLISH = "SELECT chat.file_device_publish($1,$2,$3,'data/a.pdf',$4,123,$5,$6,p_expected_at=>$7,p_project=>'device-store') AS r"
const publish = (sha: string, expected: string | null, name = 'a.pdf') =>
  db.query(PUBLISH, [item, group, device, sha, name, type, expected]).then(r => r.rows[0].r)
const REPLACE = 'SELECT * FROM chat.file_replace_as($1,$2,$3,NULL,$4)'
async function as(id: string) {
  await db.query('SET LOCAL ROLE authenticated')
  await db.query("SELECT set_config('request.jwt.claims',$1,true)", [JSON.stringify({ sub: id, role: 'authenticated' })])
}
async function fails(run: () => Promise<unknown>) {
  await db.query('SAVEPOINT refused')
  try { await run() } catch (error) { await db.query('ROLLBACK TO SAVEPOINT refused'); return error as pg.DatabaseError }
  throw Error('Expected a refusal')
}
async function upload() {
  await db.query('RESET ROLE')
  const made = await registeredUpload(db, owner, 7, 'application/pdf')
  await as(owner)
  return made
}
const row = async () => {
  await db.query('RESET ROLE')
  const { rows } = await db.query(`SELECT filename,blob_id,sha256,host_device_id,size_bytes,to_json(updated_at)#>>'{}' AS stamp
    FROM chat.workspace_items WHERE id=$1`, [item])
  await as(owner)
  return rows[0]
}

beforeAll(async () => {
  if (!['127.0.0.1', 'localhost', '[::1]'].includes(new URL(url).hostname)) throw Error('needs an isolated loopback database')
  db = new pg.Client({ connectionString: url }); await db.connect()
})
afterAll(async () => { await db?.end() })
beforeEach(async () => {
  await db.query('BEGIN')
  ;[owner, group, device, item] = Array.from({ length: 4 }, randomUUID)
  await db.query(`INSERT INTO auth.users(id,aud,role,email,raw_app_meta_data,raw_user_meta_data,created_at,updated_at)
    VALUES($1,'authenticated','authenticated',$2,'{"provider":"email"}','{}',now(),now())`, [owner, owner + '@content-writer.invalid'])
  await db.query("INSERT INTO chat.chats(id,kind,name,creator_user_id) VALUES($1,'group','content writer',$2)", [group, owner])
  await db.query("INSERT INTO chat.chat_members(chat_id,user_id,role) VALUES($1,$2,'owner')", [group, owner])
  await db.query("INSERT INTO identity.gugu_devices(device_id,user_id,label,hostname,platform) VALUES($1,$2,'fixture','fixture','linux')", [device, owner])
  await as(owner)
  await publish('ab'.repeat(32), null)
})
afterEach(async () => { await db.query('ROLLBACK') })

describe('chat.file_content_put: one writer of a file\'s new content', () => {
  it.each([['an older moment', '2020-01-01T00:00:00Z'], ['no moment', null]])(
    'a device\'s revision and an upload naming %s are refused alike, with the moment the file has', async (_, stale) => {
      const { stamp } = await row()
      const { key } = await upload()
      const revised = await fails(() => publish('cd'.repeat(32), stale))
      const replaced = await fails(() => db.query(REPLACE, [key, item, owner, stale]))
      expect(revised).toMatchObject({ hint: 'workspace_version_conflict', detail: stamp })
      expect([replaced.hint, replaced.detail, replaced.message]).toEqual([revised.hint, revised.detail, revised.message])
      expect(await row()).toMatchObject({ sha256: 'ab'.repeat(32), stamp })
    })

  it('a device file replaced by an upload is stored; a device\'s revision of it is kept on the device again', async () => {
    const { key, blob } = await upload()
    await db.query(REPLACE, [key, item, owner, (await row()).stamp])
    const stored = await row()
    expect(stored).toMatchObject({ blob_id: blob, sha256: null, host_device_id: null, size_bytes: '7' })
    await publish('cd'.repeat(32), stored.stamp, 'b.pdf')
    const kept = await row()
    expect(kept).toMatchObject({ filename: 'b.pdf', blob_id: null, sha256: 'cd'.repeat(32), host_device_id: device, size_bytes: '123' })
    expect(kept.stamp).not.toBe(stored.stamp)
    // The revision it already holds, published again: nothing is written.
    await publish('cd'.repeat(32), kept.stamp, 'b.pdf')
    expect((await row()).stamp).toBe(kept.stamp)
  })
})
