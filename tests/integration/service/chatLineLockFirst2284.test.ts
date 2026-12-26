import { randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

// A transaction that touches a conversation takes the conversation's line lock before any row.
// A message insert updated chat.chats (next_message_seq) and only then took the line in chat.assign_message_seq, so a
// transaction already holding the line that inserted its own message waited for that chats row while the first insert
// waited for the line: 40P01 on the shared backend 2026-12-05 07:28:14Z (a message insert against chat.file_device_publish,
// which holds the line from its file revision before it inserts the file's message). Holding the line in one session and
// inserting from another parks the insert exactly where that interleaving had it.
interface Client {
  connect(): Promise<void>
  end(): Promise<void>
  query<Row = Record<string, unknown>>(sql: string, values?: unknown[]): Promise<{ rows: Row[] }>
}
const { Client: PgClient } = createRequire(import.meta.url)('pg') as { Client: new (config: { connectionString: string }) => Client }
const url = (process.env.GUGU_INTEGRATION_DATABASE_URL ?? process.env.GUGU_DATABASE_URL ?? '').trim()
const clients: Client[] = []
let admin: Client
let users: string[], group: string

async function connect(): Promise<Client> {
  const client = new PgClient({ connectionString: url })
  await client.connect()
  clients.push(client)
  await client.query("SET statement_timeout = '10s'")
  return client
}
const pidOf = async (client: Client) => (await client.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0]!.pid
async function blockedBy(pid: number, blocker: number, what: string): Promise<void> {
  const deadline = Date.now() + 5000
  while (Date.now() < deadline) {
    const { rows } = await admin.query<{ blocked: boolean }>('SELECT $2::integer=ANY(pg_blocking_pids($1::integer)) AS blocked', [pid, blocker])
    if (rows[0]!.blocked) return
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  throw new Error(`RIG-FAIL: ${what}`)
}
const outcome = (run: Promise<unknown>) => run.then(() => null, (error: { code?: string; message?: string }) => error.code ?? error.message ?? 'error')
async function asUser(client: Client, id: string) {
  await client.query('SET LOCAL ROLE authenticated')
  await client.query("SELECT set_config('request.jwt.claims',$1,true)", [JSON.stringify({ sub: id, role: 'authenticated' })])
}
const insertText = (client: Client, sender: string, text: string) => client.query(
  "INSERT INTO chat.messages(id,chat_id,sender_user_id,content,content_type,client_message_id) VALUES ($1,$2,$3,$4,'text',$1)",
  [randomUUID(), group, sender, text])

// The line holder takes the line, the call under test must queue behind it, then the holder takes what a message about
// the file takes next. A call that locked the row (or the workspace tree) before the line deadlocks here (40P01).
async function lineThenRow(call: (client: Client) => Promise<unknown>, next: (client: Client) => Promise<unknown>) {
  const line = await connect(), other = await connect()
  const [linePid, otherPid] = await Promise.all([pidOf(line), pidOf(other)])
  await line.query('BEGIN')
  await line.query('SELECT chat.lock_lines(ARRAY[$1])', [group])
  await other.query('BEGIN')
  let settled: unknown
  const called = outcome(call(other).then(() => other.query('COMMIT'))).then((result) => (settled = result ?? 'committed', result))
  await blockedBy(otherPid, linePid, 'the call never queued behind the held line').catch((error: Error) => {
    throw new Error(`${error.message}; the call ended: ${String(settled)}`)
  })
  const held = outcome(next(line).then(() => line.query('COMMIT')))
  const outcomes = { held: await held, called: await called }
  console.info(JSON.stringify(outcomes))
  if (outcomes.held) await line.query('ROLLBACK')
  if (outcomes.called) await other.query('ROLLBACK')
  return outcomes
}

beforeAll(async () => {
  const parsed = new URL(url)
  if (!['postgres:', 'postgresql:'].includes(parsed.protocol) || !['localhost', '127.0.0.1', '[::1]', '::1'].includes(parsed.hostname)) {
    throw new Error('chatLineLockFirst2284 requires a disposable loopback PostgreSQL database')
  }
  admin = await connect()
  users = Array.from({ length: 2 }, () => randomUUID()).sort()
  group = randomUUID()
  await admin.query(`INSERT INTO auth.users(id,email) SELECT id::uuid, id || '@line-first.invalid' FROM unnest($1::text[]) id`, [users])
  await admin.query(`INSERT INTO identity.users(id,type,display_name) SELECT id,'human','line first' FROM unnest($1::text[]) id ON CONFLICT(id) DO NOTHING`, [users])
  await admin.query(`INSERT INTO chat.chats(id,kind,name,creator_user_id) VALUES ($1,'group','line first',$2)`, [group, users[0]])
  await admin.query(`INSERT INTO chat.chat_members(chat_id,user_id,role) SELECT $1,id,CASE WHEN id=$2 THEN 'owner' ELSE 'member' END FROM unnest($3::text[]) id`, [group, users[0], users])
})
afterAll(async () => {
  await admin.query('DELETE FROM chat.file_previews WHERE account_id=ANY($1::text[])', [users])
  await admin.query('DELETE FROM chat.file_blob_uploads WHERE uploader=ANY($1::text[])', [users])
  await admin.query('DELETE FROM chat.chats WHERE source_chat_id=$1', [group])
  await admin.query('DELETE FROM chat.chats WHERE id=$1', [group])
  await admin.query('DELETE FROM identity.users WHERE owner_user_id=ANY($1::text[])', [users])
  await admin.query('DELETE FROM identity.gugu_devices WHERE user_id=ANY($1::uuid[])', [users])
  await admin.query('DELETE FROM chat.file_blobs WHERE created_by=ANY($1::text[])', [users])
  await admin.query('DELETE FROM auth.users WHERE id=ANY($1::uuid[])', [users])
  await admin.query('DELETE FROM chat.account_revision_heads WHERE user_id=ANY($1::text[])', [users])
  await Promise.all(clients.map((client) => client.end()))
})

describe('#2284 the line before any row', () => {
  it('a message insert queues on the line before it touches the conversation row', async () => {
    const [first, second] = [users[0]!, users[1]!]
    const line = await connect(), insert = await connect()
    const [linePid, insertPid] = await Promise.all([pidOf(line), pidOf(insert)])
    // The line holder: the file-revision half of chat.file_device_publish, which then inserts its own message.
    await line.query('BEGIN')
    await line.query('SELECT chat.lock_lines(ARRAY[$1])', [group])
    await insert.query('BEGIN')
    await asUser(insert, first)
    const inserted = outcome(insertText(insert, first, 'sent while a file is being published').then(() => insert.query('COMMIT')))
    await blockedBy(insertPid, linePid, 'the message insert never queued behind the held line')
    await asUser(line, second)
    const published = outcome(insertText(line, second, 'the published file').then(() => line.query('COMMIT')))
    const outcomes = { published: await published, inserted: await inserted }
    console.info(JSON.stringify(outcomes))
    if (outcomes.published) await line.query('ROLLBACK')
    if (outcomes.inserted) await insert.query('ROLLBACK')
    expect(outcomes).toEqual({ published: null, inserted: null })
    const { rows } = await admin.query<{ n: number }>('SELECT count(*)::int AS n FROM chat.messages WHERE chat_id=$1', [group])
    expect(rows[0]!.n).toBeGreaterThanOrEqual(2)
  })

  it.each([false, true])('opening a topic queues on the line before it locks the source conversation row (from a message: %s)', async (fromMessage) => {
    const [opener, sender] = [users[0]!, users[1]!], source = fromMessage ? randomUUID() : null
    if (source) await admin.query("INSERT INTO chat.messages(id,chat_id,sender_user_id,content,content_type,client_message_id) VALUES ($1,$2,$3,'the source','text',$1)", [source, group, sender])
    const outcomes = await lineThenRow(
      (client) => asUser(client, opener).then(() => client.query("SELECT chat_id FROM chat.create_topic($1,$2,'line first')", [group, source])),
      (client) => insertText(client, sender, 'sent while a topic is being opened'))
    expect(outcomes).toEqual({ held: null, called: null })
  })

  it('deleting a message queues on the line before it locks the list head', async () => {
    const [author, sender] = [users[0]!, users[1]!], message = randomUUID()
    await admin.query("INSERT INTO chat.messages(id,chat_id,sender_user_id,content,content_type,client_message_id) VALUES ($1,$2,$3,'to be deleted','text',$1)", [message, group, author])
    const outcomes = await lineThenRow(
      (client) => asUser(client, author).then(() => client.query('SELECT * FROM chat.delete_message($1)', [message])),
      (client) => insertText(client, sender, 'sent while a message is being deleted'))
    expect(outcomes).toEqual({ held: null, called: null })
  })

  it('settling a question card queues on the line before it locks the card, the order deletion has', async () => {
    const owner = users[0]!, agent = randomUUID(), card = randomUUID(), device = randomUUID()
    await admin.query(`INSERT INTO identity.gugu_devices(device_id,user_id,label,hostname,platform) VALUES($1,$2,'Line card','fixture','linux')`, [device, owner])
    await admin.query(`INSERT INTO identity.users(id,type,display_name,owner_user_id,device_id) VALUES($1,'agent','line card',$2,$3)`, [agent, owner, device])
    await admin.query("INSERT INTO chat.chat_members(chat_id,user_id,role) VALUES ($1,$2,'member')", [group, agent])
    await admin.query("INSERT INTO chat.messages(id,chat_id,sender_user_id,content,content_type,client_message_id) VALUES ($1,$2,$3,$4,'card',$1)", [card, group, agent,
      JSON.stringify({ v: 1, type: 'question', text: 'Which?', options: ['A'], ownerUserId: owner, questionId: 'agent-question:' + card, sessionId: 's', projectId: 'p', deviceId: device, machineLabel: 'm' })])
    const outcomes = await lineThenRow(
      (client) => asUser(client, owner).then(() => client.query("SELECT chat.settle_agent_question_card($1,'withdrawn')", [card])),
      (client) => client.query('SELECT 1 FROM chat.messages WHERE id=$1 FOR UPDATE', [card]))
    expect(outcomes).toEqual({ held: null, called: null })
  })

  it('a file revision queues on the line before it locks the workspace row', async () => {
    const [sender] = [users[0]!]
    const device = randomUUID(), item = randomUUID()
    await admin.query(`INSERT INTO identity.gugu_devices(device_id,user_id,label,hostname,platform) VALUES($1,$2,'Line first','fixture','darwin')`, [device, sender])
    await admin.query(`INSERT INTO identity.group_mounts(device_id,user_id,chat_id,path) VALUES($1,$2,$3,'/private/fixture')`, [device, sender, group])
    const publishSql = `SELECT chat.file_device_publish(p_item=>$1,p_chat=>$2,p_device=>$3,p_path=>'docs/line.pdf',p_sha=>$4,p_size=>60,
      p_filename=>'line.pdf',p_type=>'application/pdf',p_expected=>$5,p_project=>'root') AS r`
    await admin.query('BEGIN')
    await asUser(admin, sender)
    const { rows: [first] } = await admin.query<{ r: { version: number } }>(publishSql, [item, group, device, 'ab'.repeat(32), null])
    await admin.query('COMMIT')
    const line = await connect(), publish = await connect()
    const [linePid, publishPid] = await Promise.all([pidOf(line), pidOf(publish)])
    // The line holder then reads the file for a message about it (chat.messages_file_ref locks the row FOR SHARE).
    await line.query('BEGIN')
    await line.query('SELECT chat.lock_lines(ARRAY[$1])', [group])
    await publish.query('BEGIN')
    await asUser(publish, sender)
    const published = outcome(publish.query(publishSql, [item, group, device, 'cd'.repeat(32), first!.r.version]).then(() => publish.query('COMMIT')))
    await blockedBy(publishPid, linePid, 'the file revision never queued behind the held line')
    const referenced = outcome(line.query('SELECT 1 FROM chat.workspace_items WHERE id=$1 FOR SHARE', [item]).then(() => line.query('COMMIT')))
    const outcomes = { referenced: await referenced, published: await published }
    console.info(JSON.stringify(outcomes))
    if (outcomes.referenced) await line.query('ROLLBACK')
    if (outcomes.published) await publish.query('ROLLBACK')
    expect(outcomes).toEqual({ referenced: null, published: null })
  })

  it('a workspace change queues on the line before it locks the item (chat.workspace_item_for)', async () => {
    const owner = users[0]!
    await admin.query('BEGIN')
    await asUser(admin, owner)
    const { rows: [folder] } = await admin.query<{ id: string }>("SELECT (chat.workspace_mkdir_as($1,$2,'line item')).id", [group, owner])
    await admin.query('COMMIT')
    const outcomes = await lineThenRow(
      (client) => asUser(client, owner).then(() => client.query("SELECT chat.workspace_move_as($1,$2,'/','line item renamed')", [folder!.id, owner])),
      (client) => client.query('SELECT 1 FROM chat.workspace_items WHERE id=$1 FOR SHARE', [folder!.id]))
    expect(outcomes).toEqual({ held: null, called: null })
  })

  it('a new folder queues on the line before the workspace tree lock (chat.workspace_lock_chat)', async () => {
    const outcomes = await lineThenRow(
      (client) => asUser(client, users[0]!).then(() => client.query("SELECT chat.workspace_mkdir_as($1,$2,'line tree')", [group, users[0]])),
      (client) => client.query('SELECT chat.workspace_lock_chat($1)', [group]))
    expect(outcomes).toEqual({ held: null, called: null })
  })

  it('a preview offer queues on the lines of the files it updates (chat.file_preview_offer)', async () => {
    const sender = users[1]!, device = randomUUID(), item = randomUUID()
    const sha = 'ef'.repeat(32)
    await admin.query(`INSERT INTO identity.gugu_devices(device_id,user_id,label,hostname,platform) VALUES($1,$2,'Line preview','fixture','darwin')`, [device, sender])
    await admin.query(`INSERT INTO identity.group_mounts(device_id,user_id,chat_id,path) VALUES($1,$2,$3,'/private/preview')`, [device, sender, group])
    await admin.query('BEGIN')
    await asUser(admin, sender)
    await admin.query(`SELECT chat.file_device_publish(p_item=>$1,p_chat=>$2,p_device=>$3,p_path=>'docs/preview.pdf',p_sha=>$4,p_size=>60,
      p_filename=>'preview.pdf',p_type=>'application/pdf',p_expected=>NULL,p_project=>'root')`, [item, group, device, sha])
    await admin.query('COMMIT')
    // The preview's stored bytes and the upload receipt that names them (what file_blob_register leaves).
    const previewSha = randomUUID().replaceAll('-', '').repeat(2), key = `staging/${sender}/${randomUUID()}`
    const { rows: [{ blob }] } = await admin.query<{ blob: string }>(`INSERT INTO chat.file_blobs(bucket_id,object_name,sha256,size_bytes,content_type,created_by)
      VALUES('oss',$1,$2,40,'image/webp',$3) RETURNING id AS blob`, [`u/${sender}/${previewSha}`, previewSha, sender])
    await admin.query('INSERT INTO chat.file_blob_uploads(staging_key,uploader,blob_id) VALUES($1,$2,$3)', [key, sender, blob])
    const outcomes = await lineThenRow(
      (client) => client.query('SELECT chat.file_preview_offer($1,$2,$3)', [sender, key, sha]),
      (client) => client.query('SELECT 1 FROM chat.workspace_items WHERE id=$1 FOR SHARE', [item]))
    expect(outcomes).toEqual({ held: null, called: null })
    const { rows: [taken] } = await admin.query<{ preview_blob_id: string }>('SELECT preview_blob_id FROM chat.workspace_items WHERE id=$1', [item])
    expect(taken!.preview_blob_id).toBe(blob)
  })
})
