import { randomUUID } from 'node:crypto'
import pg from 'pg'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'

/**
 * 20261220090000: a file a device keeps is put in its folder by chat.folder_file_put, under the rules an upload is put
 * under; the message naming any placed file is chat.attachment_message, with one check of a send of several files.
 */
const url = process.env.GUGU_INTEGRATION_DATABASE_URL ?? ''
let db: pg.Client, owner: string, member: string, group: string, device: string
const sha = 'cd'.repeat(32), type = 'application/pdf'
const PUBLISH = "SELECT chat.file_device_publish($1,$2,$3,'data/a.pdf',$4,123,$5,$6,NULL,$7,$8,'device-store') AS r"
const publish = (item: string, chat: string, name = 'a.pdf', parent: string | null = null, message: unknown = null) =>
  db.query(PUBLISH, [item, chat, device, sha, name, type, parent, message]).then(r => r.rows[0].r)
async function as(id: string) {
  await db.query('SET LOCAL ROLE authenticated')
  await db.query("SELECT set_config('request.jwt.claims',$1,true)", [JSON.stringify({ sub: id, role: 'authenticated' })])
}
async function fails(run: () => Promise<unknown>) {
  await db.query('SAVEPOINT refused')
  try { await run() } catch (error) { await db.query('ROLLBACK TO SAVEPOINT refused'); return error as pg.DatabaseError }
  throw Error('Expected a refusal')
}
const row = async (id: string) => {
  await db.query('RESET ROLE')
  const { rows } = await db.query('SELECT chat_id,parent_id,kind,filename,content_type,size_bytes,blob_id,sha256,host_device_id,host_project_id,created_by,source_message_ids FROM chat.workspace_items WHERE id=$1', [id])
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
  ;[owner, member, group, device] = Array.from({ length: 4 }, randomUUID)
  for (const id of [owner, member]) await db.query(`INSERT INTO auth.users(id,aud,role,email,raw_app_meta_data,raw_user_meta_data,created_at,updated_at)
    VALUES($1,'authenticated','authenticated',$2,'{"provider":"email"}','{}',now(),now())`, [id, id + '@device-publish.invalid'])
  await db.query("INSERT INTO chat.chats(id,kind,name,creator_user_id) VALUES($1,'group','device publish',$2)", [group, owner])
  await db.query("INSERT INTO chat.chat_members(chat_id,user_id,role) VALUES($1,$2,'owner'),($1,$3,'member')", [group, owner, member])
  await db.query("INSERT INTO identity.gugu_devices(device_id,user_id,label,hostname,platform) VALUES($1,$2,'fixture','fixture','linux')", [device, owner])
  await as(owner)
})
afterEach(async () => { await db.query('ROLLBACK') })

describe('a device\'s new file is put by chat.folder_file_put', () => {
  it('is the row an upload makes, holding what the device keeps instead of bytes', async () => {
    const item = randomUUID()
    await publish(item, group)
    expect(await row(item)).toEqual({ chat_id: group, parent_id: null, kind: 'file', filename: 'a.pdf', content_type: type, size_bytes: '123',
      blob_id: null, sha256: sha, host_device_id: device, host_project_id: 'device-store', created_by: owner, source_message_ids: [] })
  })

  it('in a DM between two people no longer friends, is refused as an upload is; once they are friends, it is made', async () => {
    const dm = randomUUID(), item = randomUUID()
    await db.query('RESET ROLE')
    await db.query("INSERT INTO chat.chats(id,kind,creator_user_id) VALUES($1,'dm',$2)", [dm, owner])
    await db.query("INSERT INTO chat.chat_members(chat_id,user_id,role) VALUES($1,$2,'member'),($1,$3,'member')", [dm, owner, member])
    await as(owner)
    expect(await fails(() => publish(item, dm))).toMatchObject({ code: '42501', hint: 'dm_friendship_required' })
    expect(await row(item)).toBeUndefined()
    await db.query('RESET ROLE')
    await db.query('INSERT INTO identity.friendships(user_a_id,user_b_id) VALUES (LEAST($1,$2),GREATEST($1,$2))', [owner, member])
    await as(owner)
    await publish(item, dm)
    expect(await row(item)).toMatchObject({ chat_id: dm, host_device_id: device })
  })

  it('goes into a folder of this chat only, and needs a name', async () => {
    const other = randomUUID()
    await db.query('RESET ROLE')
    await db.query("INSERT INTO chat.chats(id,kind,name,creator_user_id) VALUES($1,'group','other',$2)", [other, owner])
    await db.query("INSERT INTO chat.chat_members(chat_id,user_id,role) VALUES($1,$2,'owner')", [other, owner])
    await as(owner)
    const folder = async (chat: string) => (await db.query("SELECT id FROM chat.workspace_mkdir_as($1,$2,'docs')", [chat, owner])).rows[0].id as string
    const [here, there] = [await folder(group), await folder(other)]
    const item = randomUUID()
    expect(await fails(() => publish(item, group, 'a.pdf', there))).toMatchObject({ hint: 'workspace_folder_not_found' })
    expect(await fails(() => publish(item, group, '  ', here))).toMatchObject({ hint: 'file_place_invalid' })
    await publish(item, group, 'a.pdf', here)
    expect(await row(item)).toMatchObject({ chat_id: group, parent_id: here })
  })
})

describe('chat.attachment_message: one check of a send of several files', () => {
  it.each([{ send_group_id: randomUUID(), send_group_size: 11 }, { send_group_id: randomUUID() }])(
    'a device\'s publication and a share are refused alike: %j', async group_ => {
      const item = randomUUID()
      await publish(item, group)
      const published = await fails(() => publish(randomUUID(), group, 'b.pdf', null, { message_id: randomUUID(), ...group_ }))
      const shared = await fails(() => db.query('SELECT * FROM chat.attachment_share($1,$2,$3,$4,p_send_group_id=>$5,p_send_group_size=>$6)',
        [item, randomUUID(), group, owner, group_.send_group_id ?? null, group_.send_group_size ?? null]))
      expect(published).toMatchObject({ hint: 'send_group_invalid' })
      expect([shared.hint, shared.message]).toEqual([published.hint, published.message])
    })

  it('a send of two files names its group on both messages, and the setting is cleared after', async () => {
    const send = randomUUID(), [first, second] = [randomUUID(), randomUUID()]
    const sent = await publish(randomUUID(), group, 'b.pdf', null, { message_id: first, send_group_id: send, send_group_size: 2 })
    const item = randomUUID()
    await publish(item, group)
    const { rows: [shared] } = await db.query('SELECT id,send_group_id,send_group_size FROM chat.attachment_share($1,$2,$3,$4,p_send_group_id=>$5,p_send_group_size=>2)',
      [item, second, group, owner, send])
    expect([sent.message.send_group_id, sent.message.send_group_size]).toEqual([send, 2])
    expect(shared).toEqual({ id: second, send_group_id: send, send_group_size: 2 })
    expect((await db.query("SELECT current_setting('chat.send_group',true) AS s,current_setting('chat.send_group_message',true) AS m")).rows[0]).toEqual({ s: '', m: '' })
  })

  // 20261220200000: a device's publication passes attachment_message no annotations; the ones a caller bound to that
  // message id stay on it, as they do on a share or a forward (attachmentShare.test.ts).
  it("a device's publication keeps the comments its caller bound to the message; nothing bound, none", async () => {
    const notes = [{ number: 1, target: 'a.pdf', comment: '', promptText: 'Published by the device.' }]
    const bound = randomUUID()
    await db.query('SELECT chat.message_annotations_bind($1,$2)', [bound, JSON.stringify(notes)])
    expect((await publish(randomUUID(), group, 'b.pdf', null, { message_id: bound })).message.annotations).toEqual(notes)
    expect((await publish(randomUUID(), group, 'c.pdf', null, { message_id: randomUUID() })).message.annotations).toBeNull()
  })
})
