import { createHash, randomUUID } from 'node:crypto'
import { Client } from 'pg'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'

/**
 * A file reply to your own message goes where that message went, as a text reply does (20261219130000): the file
 * writers pass "no recipients given" through as NULL, so chat.inherit_own_reply_recipients fills them; an explicit []
 * still calls no one, and a replay of the send is the same send.
 */
let db: Client
let me: string, other: string, group: string

async function asUser(id = me) {
  await db.query('SET LOCAL ROLE authenticated')
  await db.query("SELECT set_config('request.jwt.claims',$1,true)", [JSON.stringify({ sub: id, role: 'authenticated' })])
}
async function staged(): Promise<string> {
  const key = `staging/${me}/${randomUUID()}`
  await db.query('RESET ROLE')
  await db.query('SET LOCAL ROLE service_role')
  await db.query('SELECT * FROM chat.file_blob_register($1,$2,$3,32,\'text/plain\',NULL,NULL)',
    [me, key, createHash('sha256').update(key).digest('hex')])
  await asUser()
  return key
}
/** The edge function's call: one file of a send, its recipients as the client gave them (`undefined`: no key). */
async function sendFile(file: Record<string, unknown>): Promise<{ id: string; to_user_ids: string[] | null }> {
  return (await db.query('SELECT id, to_user_ids FROM chat.attachment_send($1::jsonb)', [JSON.stringify([file])])).rows[0]
}
async function text(to: string[] | null, reply: string | null = null, id = randomUUID()) {
  return (await db.query(`SELECT chat.send_message_with_overlays($1,$2,$3,$4::text[],'own reply','text',$5,NULL,false,false)->'message' AS m`,
    [id, group, me, to, reply])).rows[0].m as { id: string; to_user_ids: string[] | null }
}

beforeAll(async () => {
  const url = new URL(process.env.GUGU_INTEGRATION_DATABASE_URL ?? '')
  if (!['postgres:', 'postgresql:'].includes(url.protocol) || !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)) {
    throw new Error('attachmentReplyInheritsRecipients requires a disposable loopback database')
  }
  db = new Client({ connectionString: url.href })
  await db.connect()
})
afterAll(async () => { await db?.end() })
beforeEach(async () => {
  await db.query('BEGIN')
  ;[me, other, group] = Array.from({ length: 3 }, randomUUID)
  for (const id of [me, other]) {
    await db.query(`INSERT INTO auth.users(id,aud,role,email,raw_app_meta_data,raw_user_meta_data,created_at,updated_at)
      VALUES($1,'authenticated','authenticated',$2,'{}','{}',now(),now())`, [id, `${id}@attachment-reply.invalid`])
  }
  await db.query(`INSERT INTO chat.chats(id,kind,name,creator_user_id) VALUES($1,'group','Attachment reply',$2)`, [group, me])
  await db.query(`INSERT INTO chat.chat_members(chat_id,user_id,role,listen_mode) VALUES($1,$2,'owner','passive'),($1,$3,'member','passive')`,
    [group, me, other])
  await asUser()
})
afterEach(async () => { await db?.query('ROLLBACK') })

describe('a file reply to your own message', () => {
  it('uploaded, takes the recipients of the message it replies to unless a list is given', async () => {
    const asked = await text([other])
    const commit = async (to?: unknown) => sendFile({ op: 'commit', p_staging_key: await staged(), p_message_id: randomUUID(), p_chat_id: group,
      p_sender_user_id: me, p_file_name: 'shot.txt', p_reply_to_message_id: asked.id, ...(to === undefined ? {} : { p_to_user_ids: to }) })
    expect((await commit()).to_user_ids).toEqual([other])
    expect((await commit(null)).to_user_ids).toEqual([other])
    expect((await commit([])).to_user_ids).toEqual([])
  })

  it('shared from the folder, the same', async () => {
    const asked = await text([other])
    const item = (await db.query('SELECT file_item_id FROM chat.attachment_commit($1,$2,$3,$4,\'shot.txt\')',
      [await staged(), randomUUID(), group, me])).rows[0].file_item_id
    const share = (to?: unknown) => sendFile({ op: 'share', p_item_id: item, p_message_id: randomUUID(), p_chat_id: group,
      p_sender_user_id: me, p_reply_to_message_id: asked.id, ...(to === undefined ? {} : { p_to_user_ids: to }) })
    expect((await share()).to_user_ids).toEqual([other])
    expect((await share([])).to_user_ids).toEqual([])
  })

  it('replayed after it inherited, is the same send', async () => {
    const asked = await text([other])
    const file = { op: 'commit', p_staging_key: await staged(), p_message_id: randomUUID(), p_chat_id: group,
      p_sender_user_id: me, p_file_name: 'shot.txt', p_reply_to_message_id: asked.id }
    const first = await sendFile(file)
    expect(first.to_user_ids).toEqual([other])
    expect(await sendFile(file)).toEqual(first)
    const words = await text(null, asked.id)
    expect(words.to_user_ids).toEqual([other])
    expect((await text(null, asked.id, words.id)).id).toBe(words.id)
  })
})
