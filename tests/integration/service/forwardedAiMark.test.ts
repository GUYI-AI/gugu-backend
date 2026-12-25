import { createFixtureGroup } from '../../support/groupFixture'
import { createHash, randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'

/**
 * What an agent made carries messages.ai_generated (migration 20261225040000): a forward of an agent's message, and any
 * message carrying a file an agent made, however the file was copied on the way. What people wrote and made does not, and
 * no caller can set or clear it. Every case runs inside BEGIN…ROLLBACK.
 */
interface DatabaseClient {
  connect(): Promise<void>
  end(): Promise<void>
  query<Row = Record<string, unknown>>(sql: string, values?: unknown[]): Promise<{ rows: Row[] }>
}
const { Client } = createRequire(import.meta.url)('pg') as {
  Client: new (config: { connectionString: string }) => DatabaseClient
}
let database: DatabaseClient
let person: string
let other: string
let agent: string
let group: string

async function asUser(id: string) {
  await database.query('SET LOCAL role TO authenticated')
  await database.query("SELECT set_config('request.jwt.claims', $1, true)", [JSON.stringify({ sub: id, role: 'authenticated' })])
}
async function asOwner() {
  await database.query('RESET role')
}
async function human(name: string): Promise<string> {
  await asOwner()
  const id = randomUUID()
  await database.query(`INSERT INTO auth.users (id,aud,role,email,raw_app_meta_data,raw_user_meta_data,created_at,updated_at)
    VALUES ($1,'authenticated','authenticated',$2,'{"provider":"email","providers":["email"]}','{}',now(),now())`,
  [id, `${id}@forwarded-ai-mark.invalid`])
  await database.query(`INSERT INTO identity.users (id, type, display_name) VALUES ($1,'human',$2)
    ON CONFLICT (id) DO UPDATE SET display_name = EXCLUDED.display_name`, [id, name])
  await database.query(`INSERT INTO identity.gugu_devices (device_id,user_id,label,hostname,platform)
    VALUES ($1,$2,'forwarded-ai-mark fixture','fixture','darwin')`, [`dev-${id}`, id])
  return id
}

/** Writes one message the way the client does, and answers what the writer reads back. */
async function write(by: string, forwardedFrom: string | null = null): Promise<{ id: string; ai_generated: boolean }> {
  const id = randomUUID()
  await asUser(by === agent ? person : by)
  const { rows } = await database.query<{ sent: { message: { id: string; ai_generated: boolean } } }>(
    `SELECT chat.send_message_with_overlays($1,$2,$3,'{}',$4,'text',NULL,NULL,false,false,p_forwarded_from_message_id=>$5) AS sent`,
    [id, group, by, `text ${id}`, forwardedFrom])
  await asOwner()
  return rows[0]!.sent.message
}
/** The same message as the sync path sends it. */
async function pulled(id: string, as: string): Promise<boolean> {
  await asUser(as)
  await asOwner()
  const { rows } = await database.query<{ row: { ai_generated: boolean } }>('SELECT chat.message_row($1) AS row', [id])
  return rows[0]!.row.ai_generated
}
const stored = async (id: string) =>
  (await database.query<{ ai_generated: boolean }>('SELECT ai_generated FROM chat.messages WHERE id = $1', [id])).rows[0]!.ai_generated

beforeAll(async () => {
  const url = new URL(process.env.GUGU_INTEGRATION_DATABASE_URL ?? process.env.GUGU_DATABASE_URL ?? '')
  if (!['postgres:', 'postgresql:'].includes(url.protocol) || !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) {
    throw new Error('forwardedAiMark.test requires a loopback PostgreSQL database')
  }
  database = new Client({ connectionString: url.href })
  await database.connect()
})
afterAll(async () => { await database?.end() })
beforeEach(async () => {
  await database.query('BEGIN')
  person = await human('Person')
  other = await human('Other')
  agent = randomUUID()
  await database.query(`INSERT INTO identity.users (id, type, display_name, owner_user_id, agent_public, device_id)
    VALUES ($1,'agent','Helper',$2,true,$3)`, [agent, person, `dev-${person}`])
  group = randomUUID()
  await asUser(person)
  await createFixtureGroup(database, [group, 'Marks', person, JSON.stringify([other, agent].map((user_id) => ({ user_id, role: 'member' })))])
  await asOwner()
})
afterEach(async () => {
  // ROLLBACK also undoes SET LOCAL role, and is the one statement an aborted transaction still takes.
  await database?.query('ROLLBACK')
})

describe('forwarding keeps the AI mark', () => {
  it('marks a forward of an agent message, and forwards of that forward', async () => {
    const original = await agentMessage()
    expect(await stored(original)).toBeNull() // an ordinary send adds nothing
    const first = await write(other, original)
    const second = await write(person, first.id)
    expect([first.ai_generated, second.ai_generated]).toEqual([true, true])
    expect(await pulled(second.id, other)).toBe(true)
    await asUser(other)
    const { rows } = await database.query<{ ai_generated: boolean }>('SELECT ai_generated FROM chat.messages_view WHERE id = $1', [second.id])
    await asOwner()
    expect(rows[0]!.ai_generated).toBe(true)
  })

  it('leaves what a person wrote unmarked, however often it is forwarded', async () => {
    const original = await write(person)
    const first = await write(other, original.id)
    const second = await write(person, first.id)
    expect([original.ai_generated, first.ai_generated, second.ai_generated]).toEqual([null, false, false])
    expect(await pulled(second.id, other)).toBe(false)
  })

  it('marks a forward of what an agent sent in its owner’s name', async () => {
    const id = randomUUID()
    await asOwner()
    await database.query('SET CONSTRAINTS chat.message_agent_sends_message_id_fkey DEFERRED')
    await database.query(`INSERT INTO chat.message_agent_sends(message_id, owner_user_id, agent_user_id, request_id, agent_name)
      VALUES ($1,$2,$3,$1,'Helper')`, [id, person, agent])
    await database.query(`INSERT INTO chat.messages (id, chat_id, sender_user_id, content, client_message_id, to_user_ids)
      VALUES ($1,$2,$3,'sent for my owner',$1,'{}')`, [id, group, person])
    expect((await write(other, id)).ai_generated).toBe(true)
  })

  it('marks a forwarded file the same way, through the send the client uses', async () => {
    const file = await fileFrom(agent)
    const mine = await fileFrom(person)
    const together = { p_send_group_id: randomUUID(), p_send_group_size: 2 }
    await asUser(other)
    const { rows } = await database.query<{ ai_generated: boolean }>('SELECT ai_generated FROM chat.attachment_send($1::jsonb, $2::jsonb)',
      [JSON.stringify([file, mine].map((source) => ({ op: 'forward', p_source_message_id: source, p_message_id: randomUUID(),
        p_chat_id: group, p_sender_user_id: other, p_to_user_ids: [], ...together }))), '{}'])
    await asOwner()
    expect(rows.map((row) => row.ai_generated)).toEqual([true, false])
  })

  it('finds the agent behind forwards written before the column existed', async () => {
    const first = await write(other, await agentMessage())
    await database.query('ALTER TABLE chat.messages DISABLE TRIGGER messages_keep_forwarded_ai_mark')
    await database.query('UPDATE chat.messages SET ai_generated = false WHERE id = $1', [first.id])
    await database.query('ALTER TABLE chat.messages ENABLE TRIGGER messages_keep_forwarded_ai_mark')
    expect((await write(person, first.id)).ai_generated).toBe(true)
  })

  it('takes no value from the caller, on insert or afterwards', async () => {
    const marked = await write(other, await agentMessage())
    const plain = randomUUID()
    await asUser(person)
    await database.query(`INSERT INTO chat.messages (id, chat_id, sender_user_id, content, client_message_id, ai_generated)
      VALUES ($1,$2,$3,'mine',$1,true)`, [plain, group, person])
    await asOwner()
    expect(await stored(plain)).toBe(false)
    await database.query('UPDATE chat.messages SET ai_generated = false WHERE id = ANY($1)', [[marked.id, plain]])
    expect([await stored(marked.id), await stored(plain)]).toEqual([true, false])
    await asUser(person)
    await database.query('SAVEPOINT refused')
    await expect(database.query('UPDATE chat.messages SET ai_generated = true WHERE id = $1', [plain])).rejects.toThrow(/permission denied/)
    await database.query('ROLLBACK TO SAVEPOINT refused')
    await asOwner()
  })
})

type Sent = { id: string; ai_generated: boolean | null; file_item_id: string }
/** Sends a folder file as the client does, and answers the message. */
async function share(item: string, chat: string, by = person): Promise<Sent> {
  await asUser(by === agent ? person : by)
  const { rows } = await database.query<Sent>(
    'SELECT id, ai_generated, file_item_id FROM chat.attachment_share($1,$2,$3,$4)', [item, randomUUID(), chat, by])
  await asOwner()
  return rows[0]!
}
async function forwardFile(source: string, chat: string, by: string): Promise<Sent> {
  await asUser(by)
  const { rows } = await database.query<Sent>(
    'SELECT id, ai_generated, file_item_id FROM chat.attachment_forward($1,$2,$3,$4)', [source, randomUUID(), chat, by])
  await asOwner()
  return rows[0]!
}
/** Copies a folder file as `by` does by hand, and answers the copy. */
async function copy(item: string, by: string): Promise<string> {
  await asUser(by === agent ? person : by)
  const { rows } = await database.query<{ id: string }>('SELECT id FROM chat.workspace_copy_as($1,$2)', [item, by])
  await asOwner()
  return rows[0]!.id
}
/** Replaces a file's content as `by` does: new bytes uploaded on the owner's device, put over the item. */
async function rewrite(item: string, by: string): Promise<void> {
  const key = `staging/${person}/${randomUUID()}`
  await database.query('SET LOCAL role TO service_role')
  await database.query('SELECT * FROM chat.file_blob_register($1,$2,$3,$4,$5,$6,$7)',
    [person, key, createHash('sha256').update(key).digest('hex'), 4321, 'image/png', 640, 480])
  await asOwner()
  const { rows } = await database.query<{ at: string }>('SELECT updated_at::text AS at FROM chat.workspace_items WHERE id = $1', [item])
  await asUser(person)
  await database.query('SELECT * FROM chat.file_replace_as($1,$2,$3,NULL,$4)', [key, item, by, rows[0]!.at])
  await asOwner()
}
/** A file in the group's folder that `by` made: bytes uploaded on the owner's device, placed as `by`. */
async function folderFile(by: string): Promise<string> {
  const message = await fileFrom(by)
  const { rows } = await database.query<{ file_item_id: string }>('SELECT file_item_id FROM chat.messages WHERE id = $1', [message])
  return rows[0]!.file_item_id
}
async function secondGroup(): Promise<string> {
  const id = randomUUID()
  await asUser(person)
  await createFixtureGroup(database, [id, 'Elsewhere', person, JSON.stringify([{ user_id: other, role: 'member' }])])
  await asOwner()
  return id
}

/** A file message from `by`, uploaded on the owner's device as an agent's files are, then committed. */
async function fileFrom(by: string): Promise<string> {
  const key = `staging/${person}/${randomUUID()}`
  await database.query('SET LOCAL role TO service_role')
  await database.query('SELECT * FROM chat.file_blob_register($1,$2,$3,$4,$5,$6,$7)',
    [person, key, createHash('sha256').update(key).digest('hex'), 1234, 'image/png', 640, 480])
  const id = randomUUID()
  await asUser(person)
  await database.query('SELECT * FROM chat.attachment_commit($1,$2,$3,$4,$5,$6)', [key, id, group, by, `${id}.png`, []])
  await asOwner()
  return id
}

describe('a file an agent made stays marked', () => {
  it('marks it when a person sends it from the folder, forwards it, and forwards it again', async () => {
    const sent = await share(await folderFile(agent), group)
    expect(sent.ai_generated).toBe(true)
    const elsewhere = await secondGroup()
    const first = await forwardFile(sent.id, elsewhere, other)
    const second = await forwardFile(first.id, group, person)
    expect([first.ai_generated, second.ai_generated]).toEqual([true, true])
  })

  it('keeps the mark on the copies made on the way, sent again from the other folder', async () => {
    const item = await folderFile(agent)
    const elsewhere = await secondGroup()
    const shared = await share(item, elsewhere) // another chat: a copy, made by the person
    expect(shared.file_item_id).not.toBe(item)
    expect(shared.ai_generated).toBe(true)
    expect((await share(shared.file_item_id, elsewhere, other)).ai_generated).toBe(true)

    const forwarded = await forwardFile((await share(item, group)).id, elsewhere, other)
    expect((await share(forwarded.file_item_id, elsewhere)).ai_generated).toBe(true)

    expect((await share(await copy(item, person), group)).ai_generated).toBe(true)
  })

  it('does not mark a file a person made, whoever copies it', async () => {
    const item = await folderFile(person)
    const elsewhere = await secondGroup()
    const sent = await share(item, group)
    const shared = await share(item, elsewhere)
    const forwarded = await forwardFile(sent.id, elsewhere, other)
    expect([sent.ai_generated, shared.ai_generated, forwarded.ai_generated]).toEqual([false, false, false])
    expect((await share(shared.file_item_id, elsewhere, other)).ai_generated).toBe(false)
    // an agent's copy of it is still the person's file
    expect((await share(await copy(item, agent), group)).ai_generated).toBe(false)
    await rewrite(item, person) // a person changing it changes nothing
    expect((await share(item, group)).ai_generated).toBe(false)
  })

  it('marks a person’s file once an agent has changed it, and keeps it when a person changes it again', async () => {
    const item = await folderFile(person)
    await rewrite(item, agent)
    const sent = await share(item, group)
    expect(sent.ai_generated).toBe(true)
    const elsewhere = await secondGroup()
    expect((await forwardFile(sent.id, elsewhere, other)).ai_generated).toBe(true)
    await rewrite(item, person)
    expect((await share(item, group)).ai_generated).toBe(true)
    expect((await share(await copy(item, person), group)).ai_generated).toBe(true)
  })

  it('marks a copy an agent changes, not the file it was copied from', async () => {
    const item = await folderFile(person)
    const mine = await copy(item, person)
    const agents = await copy(item, agent)
    await rewrite(agents, person)
    expect((await share(agents, group)).ai_generated).toBe(false)
    await rewrite(mine, agent)
    expect((await share(mine, group)).ai_generated).toBe(true)
    expect((await share(item, group)).ai_generated).toBe(false)
  })
})

describe('the mark outlives what it was read from', () => {
  it('stays on an agent’s messages and files after its owner’s account is erased', async () => {
    const elsewhere = await secondGroup()
    const said = await agentMessage()
    const sent = await share(await folderFile(agent), group)
    const inTheirName = randomUUID()
    await asOwner()
    await database.query('SET CONSTRAINTS chat.message_agent_sends_message_id_fkey DEFERRED')
    await database.query(`INSERT INTO chat.message_agent_sends(message_id, owner_user_id, agent_user_id, request_id, agent_name)
      VALUES ($1,$2,$3,$1,'Helper')`, [inTheirName, person, agent])
    await database.query(`INSERT INTO chat.messages (id, chat_id, sender_user_id, content, client_message_id, to_user_ids)
      VALUES ($1,$2,$3,'sent for my owner',$1,'{}')`, [inTheirName, group, person])
    await database.query('SET CONSTRAINTS ALL IMMEDIATE')
    // Deleting an account hands its groups over first; a group keeps exactly one human owner.
    await database.query('SET CONSTRAINTS ALL DEFERRED')
    await database.query('UPDATE chat.chats SET creator_user_id = $1 WHERE id = ANY($2)', [other, [group, elsewhere]])
    await database.query(`UPDATE chat.chat_members SET role = CASE WHEN user_id = $1 THEN 'owner' ELSE 'member' END
      WHERE chat_id = ANY($2) AND user_id = ANY($3)`, [other, [group, elsewhere], [person, other]])
    await database.query('SELECT identity.erase_human_account($1,$2)', [person, `${person}@forwarded-ai-mark.invalid`])
    const { rows } = await database.query<{ sender_user_id: string | null }>('SELECT sender_user_id FROM chat.messages WHERE id = $1', [said])
    expect(rows[0]!.sender_user_id).toBeNull() // the agent went with its owner
    expect([await stored(said), await stored(sent.id), await stored(inTheirName)]).toEqual([true, true, true])
    expect((await write(other, said)).ai_generated).toBe(true)
    expect((await forwardFile(sent.id, group, other)).ai_generated).toBe(true)
    expect((await share(sent.file_item_id, elsewhere, other)).ai_generated).toBe(true)
  })

  it('marks the message that puts an agent’s new content into a person’s file', async () => {
    const item = await folderFile(person)
    const key = `staging/${person}/${randomUUID()}`
    await database.query('SET LOCAL role TO service_role')
    await database.query('SELECT * FROM chat.file_blob_register($1,$2,$3,$4,$5,$6,$7)',
      [person, key, createHash('sha256').update(key).digest('hex'), 4321, 'image/png', 640, 480])
    await asOwner()
    const { rows: [before] } = await database.query<{ at: string }>('SELECT updated_at::text AS at FROM chat.workspace_items WHERE id = $1', [item])
    await asUser(person)
    const { rows } = await database.query<{ ai_generated: boolean; file_item_id: string }>(
      `SELECT ai_generated, file_item_id FROM chat.attachment_commit($1,$2,$3,$4,'new.png',p_item_id=>$5,p_expected_updated_at=>$6)`,
      [key, randomUUID(), group, agent, item, before!.at])
    await asOwner()
    expect(rows[0]).toEqual({ ai_generated: true, file_item_id: item })
  })
})

/** An agent's own message, written as its owner's device writes it. */
async function agentMessage(): Promise<string> {
  const id = randomUUID()
  await asOwner()
  await database.query(`INSERT INTO chat.messages (id, chat_id, sender_user_id, content, client_message_id, to_user_ids)
    VALUES ($1,$2,$3,'from the agent',$1,'{}')`, [id, group, agent])
  return id
}
