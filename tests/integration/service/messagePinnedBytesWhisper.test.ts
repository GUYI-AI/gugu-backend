import { createFixtureGroup } from '../../support/groupFixture'
import { createHash, randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'

/**
 * 附件消息那一半(迁移 *_attachment_publisher_whisper_pinned_bytes):
 * 消息关于那个文件(一个文件 = 一个对象,20261203000000):文件现在的字节;只读文件的字节不变;悄悄话附件直接指字节;
 * agent 收件拿到指针。App 包的发布者就是消息的发送者(迁移 *_attachment_publisher_is_sender,
 * 库里不另记一列、不沿转发链抄。
 * 每条否定配正对照;每条用例 BEGIN…ROLLBACK。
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
  [id, `${id}@message-file-publisher.invalid`])
  await database.query(`INSERT INTO identity.users (id, type, display_name) VALUES ($1,'human',$2)
    ON CONFLICT (id) DO UPDATE SET display_name = EXCLUDED.display_name`, [id, name])
  await database.query(`INSERT INTO identity.gugu_devices (device_id,user_id,label,hostname,platform)
    VALUES ($1,$2,'message-file-publisher fixture','fixture','darwin')`, [`dev-${id}`, id])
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
    id, 'Message file publisher', creator, JSON.stringify(initial.map((user_id) => ({ user_id, role: 'member' }))),
  ])
  await asOwner()
  return id
}
/** A chat of another kind (a direct one), or a group whose members are put in directly, as the server does. */
async function chatOf(kind: 'dm' | 'group', members: string[]): Promise<string> {
  await asOwner()
  const id = randomUUID()
  await database.query(`INSERT INTO chat.chats (id, kind, name, creator_user_id) VALUES ($1,$2,NULL,$3)`, [id, kind, members[0]])
  // A group needs its one human owner (a deferred check): the first one.
  for (const [i, user] of members.entries()) {
    await database.query(`INSERT INTO chat.chat_members (chat_id,user_id,role) VALUES ($1,$2,$3)`, [id, user, kind === 'group' && i === 0 ? 'owner' : 'member'])
  }
  return id
}
async function object(chatId: string, by: string, name = 'deck.pptx'): Promise<string> {
  const pointer = `${chatId}/${by}/${randomUUID()}-${name}`
  await asOwner()
  await database.query(`INSERT INTO storage.objects (bucket_id, name) VALUES ('workspace',$1)`, [pointer])
  return pointer
}
const PPTX = 'application/vnd.openxmlformats-officedocument.presentationml.presentation'
/** A binary made by `by` (a pointer, a 'workspace' blob; written directly, as the server): its item. */
async function binary(chatId: string, by: string, readOnly = false): Promise<string> {
  const pointer = await object(chatId, by)
  await asOwner()
  const { rows } = await database.query<{ id: string }>(
    `INSERT INTO chat.workspace_items (chat_id, kind, filename, content_type, blob_id, size_bytes, source_message_ids, created_by, read_only)
     VALUES ($1,'file','deck.pptx',$2,chat.file_blob_for_object('workspace',$3),100,'{}',$4,$5) RETURNING id`, [chatId, PPTX, pointer, by, readOnly])
  await asOwner()
  return rows[0]!.id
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
type Message = { id: string; chat_id: string; sender_user_id: string; content: string; content_type: string; file_item_id: string | null; file_version: number | null; forwarded_from_message_id: string | null }
const COMMIT = 'SELECT * FROM chat.attachment_commit($1,$2,$3,$4,$5,$6,NULL,NULL,false,$7)'
async function commit(caller: string, key: string, messageId: string, chatId: string, sender: string, name: string, opts: { to?: string[]; whisper?: boolean } = {}): Promise<Message> {
  await asUser(caller)
  const { rows } = await database.query<Message>(COMMIT, [key, messageId, chatId, sender, name, opts.to ?? [], opts.whisper ?? false])
  await asOwner()
  return rows[0]!
}
type Item = { id: string; chat_id: string; parent_id: string | null; filename: string; kind: string; blob_id: string | null; pointer: string | null; created_by: string; source_message_ids: string[]; version: number; size_bytes: string; content_type: string }
async function item(id: string): Promise<Item> {
  await asOwner()
  return (await database.query<Item>('SELECT id, chat_id, parent_id, filename, kind, blob_id, chat.file_blob_pointer(blob_id) AS pointer, created_by, source_message_ids, version, size_bytes, content_type FROM chat.workspace_items WHERE id = $1', [id])).rows[0]!
}
async function attachmentsFolder(chatId: string): Promise<string | null> {
  await asOwner()
  return (await database.query<{ id: string }>(`SELECT id FROM chat.workspace_items WHERE chat_id = $1 AND system_role = 'attachments'`, [chatId])).rows[0]?.id ?? null
}
async function inAttachments(chatId: string): Promise<string[]> {
  const folder = await attachmentsFolder(chatId)
  if (!folder) return []
  return (await database.query<{ filename: string }>('SELECT filename FROM chat.workspace_items WHERE parent_id = $1 ORDER BY filename', [folder])).rows.map((r) => r.filename)
}
async function consumed(key: string): Promise<string | null> {
  await asOwner()
  return (await database.query<{ message_id: string | null }>('SELECT message_id FROM chat.file_blob_uploads WHERE staging_key = $1', [key])).rows[0]!.message_id
}
const envelope = (name: string, type: string, size: number) =>
  `[附件] ${name} (${type})\n[Size] ${size}\n[Kind] ${type.startsWith('image/') ? 'image' : 'file'}`
const SEND = 'SELECT * FROM chat.send_message_idempotent($1,$2,$3,$4,$5,$6,NULL,NULL,false,false,NULL,$7,$8,NULL)'

beforeAll(async () => {
  const url = new URL(process.env.GUGU_INTEGRATION_DATABASE_URL ?? process.env.GUGU_DATABASE_URL ?? '')
  if (!['postgres:', 'postgresql:'].includes(url.protocol) || !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) {
    throw new Error('messagePinnedBytesWhisper.test requires a loopback PostgreSQL database')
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

const FORWARD = 'SELECT * FROM chat.attachment_forward($1,$2,$3,$4)'
async function forward(caller: string, sourceId: string, chatId: string): Promise<Message> {
  await asUser(caller)
  const { rows } = await database.query<Message>(FORWARD, [sourceId, randomUUID(), chatId, caller])
  await asOwner()
  return rows[0]!
}
/** 一个包:同样的字节可以被不同的人各传一次(按内容去重成同一个 blob)。 */
const PACKAGE = 'application/x-gugu-extension'
async function send(by: string, chatId: string, bytes: string, name = 'tool.guguext'): Promise<Message> {
  const up = await upload(by, bytes, PACKAGE)
  return commit(by, up.key, randomUUID(), chatId, by, name)
}

describe('消息关于那个文件:它现在的字节;只读文件的字节不变(复核要改 1)', () => {
  async function replaceAs(by: string, itemId: string): Promise<{ version: number; objectName: string }> {
    const up = await upload(by, `v2-${randomUUID()}`)
    await asUser(by)
    const { rows } = await database.query<{ version: number }>('SELECT version FROM chat.file_replace_as($1,$2,$3,1)', [up.key, itemId, by])
    await asOwner()
    const objectName = (await database.query<{ object_name: string }>('SELECT object_name FROM chat.file_blobs WHERE id = $1', [up.blob])).rows[0]!.object_name
    return { version: rows[0]!.version, objectName }
  }
  async function bytesOf(itemId: string): Promise<string> {
    return (await item(itemId)).blob_id!
  }
  async function envelopeOf(itemId: string): Promise<string> {
    await asOwner()
    return (await database.query<{ e: string }>('SELECT chat.workspace_item_envelope($1) AS e', [itemId])).rows[0]!.e
  }

  it('成员直接改条目(blob_id / version / content_type / source_message_ids / updated_at / filename / read_only):自己的、别人的都是 permission denied', async () => {
    const group = await newGroup(owner, [member])
    const own = await binary(group, member)
    const others = await binary(group, owner)
    await asUser(member)
    for (const id of [own, others]) {
      for (const [column, value] of [['blob_id', randomUUID()], ['version', 7], ['content_type', 'text/plain'], ['source_message_ids', '{x}'], ['updated_at', '2020-01-01'], ['filename', 'renamed.pptx'], ['read_only', true]] as const) {
        expect(await fails(`UPDATE chat.workspace_items SET ${column} = $1 WHERE id = $2`, [value, id])).toMatch(/permission denied/)
      }
    }
    // 对照:改名经门照常。
    await database.query('SELECT * FROM chat.workspace_move_as($1,$2,NULL,$3)', [own, member, 'renamed.pptx'])
    expect((await item(own)).filename).toBe('renamed.pptx')
  })

  it('经 file_replace_as 换内容照常成功(版本恒为 1);之前那条消息关于同一个文件,读到的是它现在的字节,正文是发出时的', async () => {
    const group = await newGroup(owner, [member])
    const id = await binary(group, owner)
    const before = await bytesOf(id)
    const env = await envelopeOf(id)
    await asUser(owner)
    const sent = (await database.query<Message>(SEND, [randomUUID(), group, owner, [], env, 'attachment', id, null])).rows[0]!
    const after = await replaceAs(member, id)
    expect(after.version).toBe(1)
    expect(await bytesOf(id)).not.toBe(before)
    expect(sent.file_version).toBe(1)
    const { rows: [message] } = await database.query<Message>('SELECT * FROM chat.messages WHERE id = $1', [sent.id])
    expect(message).toMatchObject({ file_item_id: id, file_version: 1, content: env })
    await asUser(member)
    const { rows } = await database.query<{ object_name: string }>('SELECT object_name FROM chat.file_urls_as($1::jsonb, $2)', [JSON.stringify([{ item_id: message!.file_item_id }]), member])
    await asOwner()
    expect(rows.map((r) => r.object_name)).toEqual([after.objectName])
  })

  it('改名、移动以后,消息的文件仍是那份字节:条目那一种签得到(current_version 1),收件人转发得了', async () => {
    const group = await newGroup(owner, [member])
    const other = await newGroup(member, [outsider])
    const sent = await send(owner, group, `pkg-${randomUUID()}`)
    const blob = await bytesOf(sent.file_item_id!)
    await asUser(member)
    await database.query('SELECT * FROM chat.workspace_move_as($1,$2,NULL,$3)', [sent.file_item_id, member, 'renamed.guguext'])
    await database.query('SELECT * FROM chat.workspace_move_as($1,$2,NULL,$3)', [sent.file_item_id, member, 'again.guguext'])
    await asOwner()
    expect(await item(sent.file_item_id!)).toMatchObject({ version: 1, blob_id: blob, filename: 'again.guguext' })
    await asUser(member)
    const { rows } = await database.query<{ version: number; current_version: number }>(
      'SELECT version, current_version FROM chat.file_urls_as($1::jsonb, $2)', [JSON.stringify([{ item_id: sent.file_item_id, version: 1 }]), member])
    expect(rows).toEqual([{ version: 1, current_version: 1 }])
    await asOwner()
    const moved = await forward(member, sent.id, other)
    expect((await item(moved.file_item_id!)).blob_id).toBe(blob)
  })

  it('definer 的路也改不了只读文件:字节变了 ⇒ 拒(file_read_only);read_only 本身谁都改不了(file_read_only_fixed);对照:可写文件换字节、只读文件改名都过', async () => {
    const group = await newGroup(owner, [member])
    const locked = await binary(group, owner, true)
    const open = await binary(group, owner)
    await asOwner()
    const otherBlob = (await database.query<{ b: string }>('SELECT blob_id AS b FROM chat.workspace_items WHERE id = $1', [await binary(group, member)])).rows[0]!.b
    expect(await fails('UPDATE chat.workspace_items SET blob_id = $1 WHERE id = $2', [otherBlob, locked])).toMatch(/hint: file_read_only \|/)
    expect(await fails('UPDATE chat.workspace_items SET read_only = false WHERE id = $1', [locked])).toMatch(/hint: file_read_only_fixed/)
    expect(await fails('UPDATE chat.workspace_items SET read_only = true WHERE id = $1', [open])).toMatch(/hint: file_read_only_fixed/)
    const next = await upload(owner, `x-${randomUUID()}`)
    await asUser(owner)
    expect(await fails('SELECT * FROM chat.file_replace_as($1,$2,$3,1)', [next.key, locked, owner])).toMatch(/hint: file_read_only \|/)
    await asOwner()
    // 对照:可写文件的字节照换(updated_at 跟着动),只读文件改名不碰字节也过。
    const stamp = (await database.query<{ at: string }>('SELECT updated_at::text AS at FROM chat.workspace_items WHERE id = $1', [open])).rows[0]!.at
    await database.query('UPDATE chat.workspace_items SET blob_id = $1 WHERE id = $2', [otherBlob, open])
    expect((await database.query<{ at: string }>('SELECT updated_at::text AS at FROM chat.workspace_items WHERE id = $1', [open])).rows[0]!.at).not.toBe(stamp)
    await database.query(`UPDATE chat.workspace_items SET filename = 'n.pptx' WHERE id = $1`, [locked])
    expect(await item(locked)).toMatchObject({ filename: 'n.pptx', version: 1 })
  })
})

describe('悄悄话的附件:不进群文件夹,消息直接指字节,读得到这条消息的人才签得到', () => {
  let third: string
  beforeEach(async () => { third = await human('Third') })
  type Row = Message & { file_blob_id: string | null; is_whisper: boolean }
  async function whisper(by: string, chatId: string, to: string[], bytes = `doc-${randomUUID()}`, name = 'secret.pdf'): Promise<{ sent: Row; blob: string; key: string }> {
    const up = await upload(by, bytes, 'application/pdf', 4321)
    const sent = (await commit(by, up.key, randomUUID(), chatId, by, name, { to, whisper: true })) as Row
    return { sent, blob: up.blob, key: up.key }
  }
  async function urls(as: string, refs: unknown[]): Promise<{ message_id: string | null; item_id: string | null; file_name: string; current_version: number | null }[]> {
    await asUser(as)
    const { rows } = await database.query<{ message_id: string | null; item_id: string | null; file_name: string; current_version: number | null }>(
      'SELECT * FROM chat.file_urls_as($1::jsonb, $2)', [JSON.stringify(refs), as])
    await asOwner()
    return rows
  }
  async function forwardAs(caller: string, sourceId: string, chatId: string, whisperTo?: string[]): Promise<Row> {
    await asUser(caller)
    const { rows } = await database.query<Row>('SELECT * FROM chat.attachment_forward($1,$2,$3,$4,$5,NULL,false,$6)',
      [sourceId, randomUUID(), chatId, caller, whisperTo ?? [], whisperTo !== undefined])
    await asOwner()
    return rows[0]!
  }

  it('confirms and replays a native agent attachment whisper visible only to the parties and the agent\'s owner', async () => {
    const otherAgent = await agentOf(owner, 'Second sender')
    const group = await newGroup(owner, [agent, otherAgent, member, third])
    const up = await upload(owner, randomUUID(), 'application/pdf', 100)
    const id = randomUUID()
    const annotations = [{ number: 1, target: 'page 1', comment: 'note', promptText: 'page 1 note' }]
    const sql = `SELECT * FROM chat.attachment_commit(
      $1,$2,$3,$4,'page.pdf',$5,NULL,NULL,false,true,NULL,$6,NULL,NULL,NULL,NULL,$7)`
    const args = [up.key, id, group, agent, [member], 'attached page', JSON.stringify(annotations)]
    await asUser(owner)
    const sent = (await database.query<Row>(sql, args)).rows
    expect(sent).toHaveLength(1)
    expect(sent[0]).toMatchObject({ id, chat_id: group, sender_user_id: agent, is_whisper: true,
      file_blob_id: up.blob, to_user_ids: [member], annotations })
    const metadata = await database.query<{ file_metadata: unknown }>(
      `SELECT chat.file_resolve_as(jsonb_build_object('message_id', $1::text), $2)
         - ARRAY['bucket_id','object_name'] AS file_metadata`, [id, owner])
    expect(sent[0]).toMatchObject(metadata.rows[0]!)
    expect((await database.query<Row>(sql, args)).rows).toEqual(sent)
    expect(await fails(sql, [...args.slice(0, 5), 'different caption', args[6]])).toMatch(/23505/)
    expect(await fails(sql, [...args.slice(0, 6), null])).toMatch(/23505/)
    expect(await fails(sql, [up.key, id, group, otherAgent, ...args.slice(4)])).toMatch(/code: 23505/)
    for (const [viewer, expected] of [[owner, [{ id }]], [third, []], [member, [{ id }]]] as const) {
      await asUser(viewer)
      expect((await database.query('SELECT id FROM chat.messages_view WHERE id=$1', [id])).rows).toEqual(expected)
      expect((await database.query('SELECT id FROM chat.message_history_as($1) WHERE id=$2', [group, id])).rows).toEqual(expected)
      expect((await database.query('SELECT id FROM chat.message_search_as($1,$2) WHERE id=$3',
        [group, 'attached page', id])).rows).toEqual(expected)
      expect(await urls(viewer, [{ message_id: id }])).toHaveLength(expected.length)
    }
    await asUser(owner)
    expect((await database.query('SELECT id FROM chat.messages_by_id_as($1,$2,$3)', [agent, id, group])).rows).toEqual([{ id }])
  })

  it('a member the message did not reach is answered denied, not gone; outside the chat, deleted or unknown stays gone', async () => {
    // 20261218100000_file_resolve_denied: a member outside the whisper was told the file was deleted. Each refusal has
    // its positive control. The sending agent's owner is a party to its whisper (20261222170000_whisper_owner_party).
    const group = await newGroup(owner, [agent, member, third])
    const answer = async (caller: string, actor: string, id: string): Promise<Record<string, unknown>> => {
      await asUser(caller)
      const { rows } = await database.query<{ a: Record<string, unknown> }>(
        `SELECT chat.file_resolve_as(jsonb_build_object('message_id', $1::text), $2) AS a`, [id, actor])
      await asOwner()
      return rows[0]!.a
    }
    const { sent } = await whisper(owner, group, [member])
    expect(await answer(owner, owner, sent.id)).toMatchObject({ status: 'ready' })
    expect(await answer(member, member, sent.id)).toMatchObject({ status: 'ready' })
    // The refusal names nothing of the message or its file.
    expect(await answer(third, third, sent.id)).toEqual({ status: 'denied' })
    // Outside the chat, or no such message: gone, as before; a nonmember learns nothing of what is there.
    expect(await answer(outsider, outsider, sent.id)).toMatchObject({ status: 'gone' })
    expect(await answer(third, third, randomUUID())).toMatchObject({ status: 'gone' })
    // An agent's whisper: its owner reads it as the agent and as themself; another member it did not reach is denied.
    const up = await upload(owner, `agent-${randomUUID()}`, 'image/png', 73)
    const agentSent = await commit(owner, up.key, randomUUID(), group, agent, 'green.png', { to: [member], whisper: true })
    expect(await answer(owner, agent, agentSent.id)).toMatchObject({ status: 'ready' })
    expect(await answer(owner, owner, agentSent.id)).toMatchObject({ status: 'ready' })
    expect(await answer(third, third, agentSent.id)).toEqual({ status: 'denied' })
    // Deleted by its sender (chat.delete_message sets deleted_at, not retracted_at): gone for every reader.
    const { sent: deleted } = await whisper(owner, group, [member])
    await asUser(owner)
    await database.query('SELECT chat.delete_message($1)', [deleted.id])
    await asOwner()
    expect((await database.query('SELECT deleted_at IS NOT NULL AS d, retracted_at IS NULL AS r FROM chat.messages WHERE id = $1', [deleted.id])).rows)
      .toEqual([{ d: true, r: true }])
    expect(await answer(member, member, deleted.id)).toMatchObject({ status: 'gone' })
    expect(await answer(third, third, deleted.id)).toMatchObject({ status: 'gone' })
  })

  it('提交:消息指那份字节,群文件夹里什么都没有;正文是带名字的信封;视图里有 file_blob_id', async () => {
    const group = await newGroup(owner, [member, third])
    const { sent, blob, key } = await whisper(owner, group, [member])
    expect(sent).toMatchObject({ is_whisper: true, file_item_id: null, file_version: null, file_blob_id: blob })
    expect(sent.content).toBe(envelope('secret.pdf', 'application/pdf', 4321))
    expect(await inAttachments(group)).toEqual([])
    expect(await consumed(key)).toBe(sent.id)
    // 对照:同一个群里不是悄悄话的附件照旧进「附件」。
    const up = await upload(owner, `open-${randomUUID()}`, 'application/pdf', 99)
    await commit(owner, up.key, randomUUID(), group, owner, 'open.pdf')
    expect(await inAttachments(group)).toEqual(['open.pdf'])
  })

  it('签链接按消息要:收发两边签得到(带名字),同群的第三人、删了以后都签不到;条目那一种回 current_version(恒为 1)', async () => {
    const group = await newGroup(owner, [member, third])
    const { sent } = await whisper(owner, group, [member])
    expect((await urls(owner, [{ message_id: sent.id }])).map((r) => [r.message_id, r.file_name])).toEqual([[sent.id, 'secret.pdf']])
    expect((await urls(member, [{ message_id: sent.id }])).length).toBe(1)
    expect(await urls(third, [{ message_id: sent.id }])).toEqual([])
    const open = await send(owner, group, `pkg-${randomUUID()}`)
    expect((await urls(third, [{ item_id: open.file_item_id, version: open.file_version }])).map((r) => [r.item_id, r.current_version])).toEqual([[open.file_item_id, 1]])
    await asOwner()
    // 撤回的就是删了的(20261219182500_close_message_retraction)。
    await database.query('UPDATE chat.messages SET deleted_at = now() WHERE id = $1', [sent.id])
    expect(await urls(member, [{ message_id: sent.id }])).toEqual([])
  })

  it('字节的来路:直接插一条指别人字节的悄悄话 ⇒ 拒;伪造 forwarded_from 指自己读不到的悄悄话 ⇒ 拒;读得到的 ⇒ 过', async () => {
    const group = await newGroup(owner, [member, third])
    const { sent, blob } = await whisper(owner, group, [member])
    const INSERT = `INSERT INTO chat.messages (id, chat_id, sender_user_id, to_user_ids, content, content_type, is_whisper, file_blob_id, forwarded_from_message_id)
      VALUES ($1,$2,$3,$4,$5,'attachment',true,$6,$7)`
    await asUser(third)
    expect(await fails(INSERT, [randomUUID(), group, third, [owner], sent.content, blob, null])).toMatch(/hint: message_file_not_here/)
    expect(await fails(INSERT, [randomUUID(), group, third, [owner], sent.content, blob, sent.id])).toMatch(/hint: message_file_not_here/)
    await asUser(member)
    await database.query(INSERT, [randomUUID(), group, member, [owner], sent.content, blob, sent.id])
    // 发的人删了以后,收件人也不能再「转发自它」把字节带出来(attachment_forward、/urls 同样拒)。撤回的就是删了的
    // (20261219182500_close_message_retraction)。
    const later = await whisper(owner, group, [member])
    await asOwner()
    await database.query('UPDATE chat.messages SET deleted_at = now() WHERE id = $1', [later.sent.id])
    await asUser(member)
    expect(await fails(INSERT, [randomUUID(), group, member, [owner], later.sent.content, later.blob, later.sent.id])).toMatch(/hint: message_file_not_here/)
    // 正文要是这份字节的信封。
    expect(await fails(INSERT, [randomUUID(), group, member, [owner], envelope('x.pdf', 'application/pdf', 1), blob, sent.id])).toMatch(/hint: message_file_envelope/)
    await asOwner()
  })

  it('转发:不是收件人 ⇒ 拒;收件人转进普通群 ⇒ 目标「附件」里建条目、同一个 blob;转成悄悄话 ⇒ 指同一份字节', async () => {
    const group = await newGroup(owner, [member, third])
    const other = await newGroup(member, [outsider])
    const { sent, blob } = await whisper(owner, group, [member])
    await asUser(third)
    expect(await fails('SELECT * FROM chat.attachment_forward($1,$2,$3,$4)', [sent.id, randomUUID(), other, third])).toMatch(/hint: attachment_source_not_found/)
    const open = await forwardAs(member, sent.id, other)
    expect(open).toMatchObject({ file_blob_id: null, forwarded_from_message_id: sent.id })
    expect((await item(open.file_item_id!)).blob_id).toBe(blob)
    expect(await inAttachments(other)).toEqual(['secret.pdf'])
    const again = await forwardAs(member, sent.id, other, [outsider])
    expect(again).toMatchObject({ is_whisper: true, file_item_id: null, file_blob_id: blob })
    expect(again.content).toBe(sent.content)
    expect(await inAttachments(other)).toEqual(['secret.pdf'])
  })

  it('回收:上传登记没了、只剩消息指着 ⇒ 还在用;删了(软删)也还在用;消息行硬删 ⇒ 进回收队列、没人用了', async () => {
    const group = await newGroup(owner, [member])
    const { sent, blob, key } = await whisper(owner, group, [member], `gc-${randomUUID()}`)
    await asOwner()
    await database.query('DELETE FROM chat.file_blob_uploads WHERE staging_key = $1', [key])
    const inUse = async () => (await database.query<{ u: boolean }>('SELECT chat.file_blob_in_use($1) AS u', [blob])).rows[0]!.u
    expect(await inUse()).toBe(true)
    // 删了不放字节:行还在(软删,撤回的就是删了的),回收不动它。
    await database.query('UPDATE chat.messages SET deleted_at = now() WHERE id = $1', [sent.id])
    expect(await inUse()).toBe(true)
    await database.query('DELETE FROM chat.file_blob_gc WHERE blob_id = $1', [blob])
    await database.query('DELETE FROM chat.messages WHERE id = $1', [sent.id])
    expect(await inUse()).toBe(false)
    expect((await database.query('SELECT 1 FROM chat.file_blob_gc WHERE blob_id = $1', [blob])).rowCount).toBe(1)
  })

  it('形状与不变:不是悄悄话的不能指字节;发出后正文、指向都改不了', async () => {
    const group = await newGroup(owner, [member])
    const { sent, blob } = await whisper(owner, group, [member])
    await asOwner()
    // 来路对(登记到这条消息上),只是不是悄悄话 ⇒ CHECK 拒。
    const id = randomUUID()
    const up = await upload(owner, `shape-${randomUUID()}`, 'application/pdf', 4321)
    await database.query('UPDATE chat.file_blob_uploads SET message_id = $1 WHERE staging_key = $2', [id, up.key])
    expect(await fails(`INSERT INTO chat.messages (id, chat_id, sender_user_id, content, content_type, is_whisper, file_blob_id)
      VALUES ($1,$2,$3,$4,'attachment',false,$5)`, [id, group, owner, envelope('a.pdf', 'application/pdf', 4321), up.blob])).toMatch(/messages_file_blob_shape/)
    await asUser(owner)
    expect(await fails('UPDATE chat.messages SET content = $1 WHERE id = $2', ['edited', sent.id])).toMatch(/hint: message_file_fixed/)
    await asServiceRole()
    expect(await fails('UPDATE chat.messages SET file_blob_id = $1 WHERE id = $2', [up.blob, sent.id])).toMatch(/hint: message_file_fixed/)
    await asOwner()
    expect((await database.query<{ b: string }>('SELECT file_blob_id AS b FROM chat.messages WHERE id = $1', [sent.id])).rows[0]!.b).toBe(blob)
  })

  it('agent 收件(pull_agent_inbox_v2)拿到指针:file_blob_id / file_item_id / file_version(没有发布者那一列)', async () => {
    const group = await chatOf('group', [owner, member, agent])
    const { sent, blob } = await whisper(member, group, [agent])
    await asUser(owner)
    const { rows } = await database.query<Record<string, unknown>>('SELECT * FROM identity.pull_agent_inbox_v2($1)', [agent])
    await asOwner()
    const row = rows.find((r) => r.id === sent.id)
    expect(row).toMatchObject({ file_blob_id: blob, file_item_id: null, file_version: null })
    expect(row).not.toHaveProperty('file_publisher_user_id')
  })
})

// 发布者 = 消息的发送者。库里不另记、不推算 —— 这一列、算它的触发器和函数都没有了(视图、发消息、提交 / 转发回的行也没有)。
describe('发布者就是发送者:库里没有另记的那一列', () => {
  it('chat.messages、messages_view 没有 file_publisher_user_id;算它的函数没了;提交、转发回的行里也没有', async () => {
    await asOwner()
    const { rows: columns } = await database.query<{ table_name: string }>(
      `SELECT table_name FROM information_schema.columns
        WHERE table_schema = 'chat' AND table_name IN ('messages', 'messages_view') AND column_name = 'file_publisher_user_id'`)
    expect(columns).toEqual([])
    const { rows: gone } = await database.query<{ f: string | null }>(
      `SELECT to_regprocedure(f) AS f FROM unnest(ARRAY['chat.set_message_file_publisher()', 'chat.legacy_card_publisher(text,text,text,text,integer)',
        'chat.chat_media_uploader(text,text)']) AS f`)
    expect(gone).toEqual([{ f: null }, { f: null }, { f: null }])
    // 对照:同一个查法认得出还在的那一列。
    expect((await database.query(`SELECT 1 FROM information_schema.columns
      WHERE table_schema = 'chat' AND table_name = 'messages_view' AND column_name = 'file_blob_id'`)).rowCount).toBe(1)
    const group = await newGroup(owner, [member])
    const other = await newGroup(member, [outsider])
    const sent = await send(owner, group, `pkg-${randomUUID()}`)
    const moved = await forward(member, sent.id, other)
    expect(sent).not.toHaveProperty('file_publisher_user_id')
    expect([sent.sender_user_id, moved.sender_user_id]).toEqual([owner, member])
  })
})
