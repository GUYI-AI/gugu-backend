import { createFixtureGroup } from '../../support/groupFixture'
import { createHash, randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'

/**
 * One send's rows are written in one transaction (migration *_attachment_send, gugu#4903): chat.attachment_send runs the
 * functions that write one file (commit, forward, share, a device's publication) for every file of the send, in order,
 * so a reader receives them together; any refusal writes nothing. Every case runs inside BEGIN…ROLLBACK.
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
let sender: string
let reader: string
let agent: string
let group: string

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
    const e = error as Error & { hint?: string }
    return `${e.message} | hint: ${e.hint ?? ''}`
  }
  await database.query('RELEASE SAVEPOINT expected_failure')
  throw new Error(`expected failure, but succeeded: ${sql}`)
}
async function human(name: string): Promise<string> {
  await asOwner()
  const id = randomUUID()
  await database.query(`INSERT INTO auth.users (id,aud,role,email,raw_app_meta_data,raw_user_meta_data,created_at,updated_at)
    VALUES ($1,'authenticated','authenticated',$2,'{"provider":"email","providers":["email"]}','{}',now(),now())`,
  [id, `${id}@message-send-groups.invalid`])
  await database.query(`INSERT INTO identity.users (id, type, display_name) VALUES ($1,'human',$2)
    ON CONFLICT (id) DO UPDATE SET display_name = EXCLUDED.display_name`, [id, name])
  await database.query(`INSERT INTO identity.gugu_devices (device_id,user_id,label,hostname,platform)
    VALUES ($1,$2,'message-send-groups fixture','fixture','darwin')`, [`dev-${id}`, id])
  return id
}
async function agentOf(ownerId: string, name: string): Promise<string> {
  await asOwner()
  const id = randomUUID()
  await database.query(`INSERT INTO identity.users (id, type, display_name, owner_user_id, agent_public, device_id)
    VALUES ($1,'agent',$2,$3,true,$4)`, [id, name, ownerId, `dev-${ownerId}`])
  return id
}
const sha = (text: string) => createHash('sha256').update(text).digest('hex')
/** What the attachments function does once it has read the bytes: an upload registered for `by` (service_role). */
async function upload(by: string, type = 'image/png'): Promise<string> {
  const key = `staging/${by}/${randomUUID()}`
  await asServiceRole()
  await database.query('SELECT * FROM chat.file_blob_register($1,$2,$3,$4,$5,$6,$7)', [by, key, sha(randomUUID()), 1234, type, 640, 480])
  await asOwner()
  return key
}
type Sent = { id: string; send_group_id: string | null; send_group_size: number | null; content: string }

beforeAll(async () => {
  const url = new URL(process.env.GUGU_INTEGRATION_DATABASE_URL ?? process.env.GUGU_DATABASE_URL ?? '')
  if (!['postgres:', 'postgresql:'].includes(url.protocol) || !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) {
    throw new Error('attachmentSend4903.test requires a loopback PostgreSQL database')
  }
  database = new Client({ connectionString: url.href })
  await database.connect()
})
afterAll(async () => { await database?.end() })
beforeEach(async () => {
  await database.query('BEGIN')
  sender = await human('Sender')
  reader = await human('Reader')
  agent = await agentOf(reader, 'Reader Agent')
  group = randomUUID()
  await asUser(sender)
  await createFixtureGroup(database, [group, 'Send groups', sender, JSON.stringify([reader, agent].map((user_id) => ({ user_id, role: 'member' })))])
  await asOwner()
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

const SEND = 'SELECT * FROM chat.attachment_send($1::jsonb, $2::jsonb)'
/** A commit entry of a send: an upload registered for the sender, written by attachment_send. */
async function commitEntry(name: string, sendGroup: { id: string; size: number } | null, caption?: string) {
  return { op: 'commit', p_staging_key: await upload(sender), p_message_id: randomUUID(), p_chat_id: group, p_sender_user_id: sender,
    p_file_name: name, p_to_user_ids: [], ...(caption ? { p_caption: caption } : {}),
    ...(sendGroup ? { p_send_group_id: sendGroup.id, p_send_group_size: sendGroup.size } : {}) }
}
async function send(entries: unknown[], texts: Record<string, string> = {}): Promise<Sent[]> {
  await asUser(sender)
  const { rows } = await database.query<Sent>(SEND, [JSON.stringify(entries), JSON.stringify(texts)])
  await asOwner()
  return rows
}
async function sendFails(entries: unknown[]): Promise<string> {
  await asUser(sender)
  const failure = await fails(SEND, [JSON.stringify(entries), '{}'])
  await asOwner()
  return failure
}
const rowsIn = async (chat: string) =>
  (await database.query<{ id: string }>('SELECT id FROM chat.messages WHERE chat_id = $1 AND content_type = $2 ORDER BY seq', [chat, 'attachment'])).rows.map((row) => row.id)

describe('#4903 a send is written in one transaction', () => {
  it('writes every file of a send, in order, as one send; one file is a send of one', async () => {
    const group3 = { id: randomUUID(), size: 3 }
    const entries = [await commitEntry('a.png', group3, 'three of them'), await commitEntry('b.png', group3), await commitEntry('c.png', group3)]
    const sent = await send(entries)
    expect(sent.map((row) => row.id)).toEqual(entries.map((entry) => entry.p_message_id))
    expect(sent.map((row) => [row.send_group_id, row.send_group_size])).toEqual(Array(3).fill([group3.id, 3]))
    expect(sent[0]!.content).toContain('three of them')
    expect(await rowsIn(group)).toEqual(entries.map((entry) => entry.p_message_id))
    // The reader sees each file's image size from the first row on.
    await asUser(reader)
    const seen = await database.query<{ file_metadata: { width?: number; height?: number } | null }>(
      'SELECT file_metadata FROM chat.messages_view WHERE id = ANY($1)', [sent.map((row) => row.id)])
    await asOwner()
    expect(seen.rows.map((row) => [row.file_metadata?.width, row.file_metadata?.height])).toEqual(Array(3).fill([640, 480]))
    const alone = await send([await commitEntry('d.png', null)])
    expect([alone[0]!.send_group_id, alone[0]!.send_group_size]).toEqual([null, null])
  })

  it('writes part of a send (a file that could not be prepared goes later, on its own)', async () => {
    const three = { id: randomUUID(), size: 3 }
    const first = await send([await commitEntry('a.png', three), await commitEntry('b.png', three)])
    const later = await send([await commitEntry('c.png', three)])
    expect([...first, ...later].map((row) => [row.send_group_id, row.send_group_size])).toEqual(Array(3).fill([three.id, 3]))
  })

  it('refuses a send whose files do not name one group of at least their number, and writes nothing of a refused send', async () => {
    const tooSmall = { id: randomUUID(), size: 2 }
    expect(await sendFails([await commitEntry('a.png', tooSmall), await commitEntry('b.png', tooSmall), await commitEntry('c.png', tooSmall)]))
      .toMatch(/hint: send_group_invalid/)
    const id = randomUUID()
    expect(await sendFails([await commitEntry('a.png', { id, size: 2 }), await commitEntry('b.png', { id, size: 3 })])).toMatch(/hint: send_group_invalid/)
    expect(await sendFails([await commitEntry('a.png', { id: randomUUID(), size: 2 }), await commitEntry('b.png', { id: randomUUID(), size: 2 })]))
      .toMatch(/hint: send_group_invalid/)
    expect(await sendFails([await commitEntry('a.png', null), await commitEntry('b.png', null)])).toMatch(/hint: send_group_invalid/)
    expect(await sendFails([])).toMatch(/hint: send_group_invalid/)
    expect(await sendFails([{ op: 'delete' }])).toMatch(/hint: send_group_invalid/)
    // The second file is not an upload of the sender's: the first is not written either.
    const pair = { id: randomUUID(), size: 2 }
    const second = { ...await commitEntry('b.png', pair), p_staging_key: `staging/${reader}/${randomUUID()}` }
    await sendFails([await commitEntry('a.png', pair), second])
    expect(await rowsIn(group)).toEqual([])
  })

  it('forwards and shares a send together, through the same functions', async () => {
    const pair = { id: randomUUID(), size: 2 }
    const sources = await send([await commitEntry('a.png', pair), await commitEntry('b.png', pair, 'both')])
    const target = randomUUID()
    await asUser(sender)
    await createFixtureGroup(database, [target, 'Forwarded to', sender, JSON.stringify([{ user_id: reader, role: 'member' }])])
    await asOwner()
    const landed = { id: randomUUID(), size: 2 }
    const copies = await send(sources.map((source) => ({ op: 'forward', p_source_message_id: source.id, p_message_id: randomUUID(),
      p_chat_id: target, p_sender_user_id: sender, p_to_user_ids: [], p_send_group_id: landed.id, p_send_group_size: 2 })))
    expect(copies.map((row) => [row.send_group_id, row.send_group_size])).toEqual([[landed.id, 2], [landed.id, 2]])
    expect(copies[1]!.content).toContain('both')
    const items = (await database.query<{ file_item_id: string }>('SELECT file_item_id FROM chat.messages WHERE id = ANY($1) ORDER BY seq',
      [sources.map((row) => row.id)])).rows
    const shared = { id: randomUUID(), size: 2 }
    const refs = await send(items.map((item, index) => ({ op: 'share', p_item_id: item.file_item_id, p_message_id: randomUUID(), p_chat_id: group,
      p_sender_user_id: sender, p_to_user_ids: [], ...(index === 0 ? { p_caption: 'again' } : {}), p_send_group_id: shared.id, p_send_group_size: 2 })))
    expect(refs.map((row) => [row.send_group_id, row.send_group_size])).toEqual([[shared.id, 2], [shared.id, 2]])
    expect(refs[0]!.content).toContain('again')
  })

  it('writes as the caller: another member cannot send as the sender', async () => {
    const entry = await commitEntry('a.png', null)
    await asUser(reader)
    expect(await fails(SEND, [JSON.stringify([entry]), '{}'])).not.toBe('')
    await asOwner()
    expect(await rowsIn(group)).toEqual([])
  })
})

describe('sticker presentation on ordinary attachments', () => {
  async function deviceEntry(name: string, options: Record<string, unknown> = {}) {
    await asUser(sender)
    const folder = (await database.query<{ id: string }>(
      "SELECT id FROM chat.workspace_mkdir_as($1,$2,'附件')", [group, sender])).rows[0]!.id
    await asOwner()
    const item = randomUUID()
    return { op: 'publish', p_item: item, p_chat: group, p_device: `dev-${sender}`,
      p_project: 'device-store', p_path: `${item}/${name}`, p_sha: sha(randomUUID()), p_size: 1234,
      p_filename: name, p_type: 'image/png', p_parent: folder,
      p_message: { message_id: randomUUID(), sender_user_id: sender, ...options } }
  }

  it('keeps a sticker or an ordinary picture on the same device or cloud path the sender chose', async () => {
    const deviceSticker = await deviceEntry('device-sticker.png', { is_sticker: true })
    const devicePicture = await deviceEntry('device-picture.png')
    const cloudSticker = await commitEntry('cloud-sticker.png', null)
    const cloudPicture = await commitEntry('cloud-picture.png', null)
    for (const [entry, marker, id, device, path] of [
      [deviceSticker, true, deviceSticker.p_message.message_id, deviceSticker.p_device, deviceSticker.p_path],
      [devicePicture, false, devicePicture.p_message.message_id, devicePicture.p_device, devicePicture.p_path],
      [{ ...cloudSticker, p_is_sticker: true }, true, cloudSticker.p_message_id, null, null],
      [cloudPicture, false, cloudPicture.p_message_id, null, null],
    ] as const) {
      const [receipt] = await send([entry])
      expect(receipt).toMatchObject({ id, content_type: 'attachment', is_sticker: marker })
      await asUser(reader)
      const seen = await database.query<{ is_sticker: boolean; file_item_id: string }>(
        'SELECT is_sticker,file_item_id FROM chat.messages_view WHERE id=$1', [id])
      expect(seen.rows).toEqual([{ is_sticker: marker, file_item_id: expect.any(String) }])
      const itemId = seen.rows[0]!.file_item_id
      const file = await database.query('SELECT id,parent_id,chat_id FROM chat.workspace_get_as($1,$2)', [itemId, reader])
      expect(file.rows).toEqual([{ id: itemId, parent_id: deviceSticker.p_parent, chat_id: group }])
      await asOwner()
      const custody = await database.query(
        'SELECT host_device_id,host_project_id,relative_path FROM chat.workspace_items WHERE id=$1', [itemId])
      expect(custody.rows).toEqual([{ host_device_id: device, host_project_id: device ? 'device-store' : null, relative_path: path }])
    }
  })

  it('refuses a non-boolean device sticker marker before publishing a file or a message', async () => {
    for (const value of ['true', 1, null]) {
      const item = await deviceEntry('invalid.png', { is_sticker: value })
      expect(await sendFails([item])).toMatch(/is_sticker must be a boolean/)
      expect((await database.query('SELECT id FROM chat.workspace_items WHERE id=$1', [item.p_item])).rows).toEqual([])
      expect(await rowsIn(group)).toEqual([])
    }
  })

  it('preserves presentation in the receipt, history, channel row, group file and regular forwards', async () => {
    const first = await commitEntry('sticker.png', null)
    const ordinary = await commitEntry('image.png', null)
    const [sticker] = await send([{ ...first, p_is_sticker: true, p_to_user_ids: [agent] }])
    const [image] = await send([ordinary])
    expect(sticker).toMatchObject({ is_sticker: true, content_type: 'attachment' })
    expect(image).toMatchObject({ is_sticker: false, content_type: 'attachment' })
    expect(await sendFails([{ ...first, p_to_user_ids:[agent] }])).toContain('idempotency conflict')
    await asUser(reader)
    for (const [sql,args] of [
      ['SELECT is_sticker FROM chat.message_history_as($1,$2) WHERE id=$3', [group,agent,sticker!.id]],
      ['SELECT is_sticker FROM chat.messages_by_id_as($1,$2,$3) WHERE id=$2', [agent,sticker!.id,group]],
      ['SELECT is_sticker FROM chat.message_search_as($1,$2,$3) WHERE id=$4', [group,'sticker',agent,sticker!.id]],
      ['SELECT is_sticker FROM identity.pull_agent_inbox_v2($1,$2) WHERE id=$3', [agent,group,sticker!.id]],
    ] as const) {
      expect((await database.query(sql,[...args])).rows,sql).toEqual([{is_sticker:true}])
    }
    for (const [source, flag] of [[sticker!, true], [image!, false]] as const) {
      const forward = { op: 'forward', p_source_message_id: source.id, p_message_id: randomUUID(),
        p_chat_id: group, p_sender_user_id: sender, p_is_sticker: !flag }
      const [copy] = await send([forward])
      expect(copy).toMatchObject({ is_sticker: flag, forwarded_from_message_id: source.id, content_type: 'attachment' })
      await asUser(reader)
      const seen = await database.query('SELECT v.is_sticker, i.chat_id FROM chat.messages_view v JOIN chat.workspace_items i ON i.id=v.file_item_id WHERE v.id=$1', [copy!.id])
      expect(seen.rows).toEqual([{ is_sticker: flag, chat_id: group }])
      await asOwner()
      const wire = await database.query("SELECT chat.message_row($1)->'is_sticker' AS is_sticker", [copy!.id])
      expect(wire.rows).toEqual([{ is_sticker: flag }])
    }
    // A raw canonical-writer RPC is subject to the same source-derived flag as /forward.
    await asUser(sender)
    const direct = await database.query("SELECT is_sticker FROM chat.send_message_idempotent($1,$2,$3,'{}',$4,'attachment',NULL,NULL,false,false,p_file_item_id=>$5,p_file_version=>1,p_forwarded_from_message_id=>$6,p_is_sticker=>true)",
      [randomUUID(),group,sender,image!.content,(image as Sent & {file_item_id:string}).file_item_id,image!.id])
    expect(direct.rows).toEqual([{is_sticker:false}])
    await asOwner()
    expect(await fails("INSERT INTO chat.messages (id,chat_id,sender_user_id,to_user_ids,content,content_type,is_sticker) VALUES ($1,$2,$3,'{}','no image','text',true)",
      [randomUUID(), group, sender])).toContain('messages_sticker_attachment')
  })

  it('shares a group file as a sticker and explicitly reuses an ordinary, visible group image as a sticker', async () => {
    const [original] = await send([await commitEntry('public.png', null)])
    const { id, file_item_id: file } = original as Sent & { file_item_id: string }
    const [shared] = await send([{ op: 'share', p_item_id: file, p_message_id: randomUUID(), p_chat_id: group, p_sender_user_id: sender, p_is_sticker: true }])
    expect(shared).toMatchObject({ is_sticker: true, file_item_id: file })
    const reuseId = randomUUID()
    const args = [group, id, reuseId, agent]
    const reuse = 'SELECT is_sticker, file_item_id, reply_to_message_id FROM chat.sticker_reshare_as($1,$2,$3,$4)'
    await asUser(reader) // this person actually owns the agent
    expect((await database.query(reuse, args)).rows).toEqual([{ is_sticker: true, file_item_id: file, reply_to_message_id: id }])
    expect((await database.query(reuse, args)).rows).toHaveLength(1)
    await asUser(sender) // can read the source but cannot impersonate the other member's agent
    expect(await fails(reuse, [group, id, randomUUID(), agent])).toContain('cannot send')
    const whisper = await commitEntry('private.png', null)
    await send([{ ...whisper, p_is_whisper: true, p_to_user_ids: [reader] }])
    await asUser(reader)
    expect(await fails(reuse, [group, whisper.p_message_id, randomUUID(), agent])).toContain('not an eligible public image')
  })
})
