import { createHash, randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

// Third change: a function that locks a conversation's chats row takes the conversation's line first.
// A message insert takes the line and then updates the chats row (assign_message_seq), so a function that held the chats
// row and only then reached the line (from a message it inserts or a revision it publishes) deadlocked with a plain
// message in the same conversation (40P01). Here one session holds the line, the function under test must queue behind
// it, and then the line holder locks the chats row the way the message insert does next. Both must commit.
interface Client {
  connect(): Promise<void>
  end(): Promise<void>
  query<Row = Record<string, unknown>>(sql: string, values?: unknown[]): Promise<{ rows: Row[] }>
}
const { Client: PgClient } = createRequire(import.meta.url)('pg') as { Client: new (config: { connectionString: string }) => Client }
const url = (process.env.GUGU_INTEGRATION_DATABASE_URL ?? process.env.GUGU_DATABASE_URL ?? '').trim()
const clients: Client[] = []
const groups: string[] = []
let admin: Client
let users: string[]

async function connect(): Promise<Client> {
  const client = new PgClient({ connectionString: url })
  await client.connect()
  clients.push(client)
  await client.query("SET statement_timeout = '10s'")
  return client
}
const pidOf = async (client: Client) => (await client.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0]!.pid
const outcome = (run: Promise<unknown>) => run.then(() => null, (error: { code?: string; message?: string }) => error.code ?? error.message ?? 'error')
async function asUser(client: Client, id: string) {
  await client.query('SET LOCAL ROLE authenticated')
  await client.query("SELECT set_config('request.jwt.claims',$1,true)", [JSON.stringify({ sub: id, role: 'authenticated' })])
}
async function newGroup(): Promise<string> {
  const group = randomUUID()
  groups.push(group)
  await admin.query(`INSERT INTO chat.chats(id,kind,name,creator_user_id) VALUES ($1,'group','line before chats row',$2)`, [group, users[0]])
  await admin.query(`INSERT INTO chat.chat_members(chat_id,user_id,role) SELECT $1,id,CASE WHEN id=$2 THEN 'owner' ELSE 'member' END FROM unnest($3::text[]) id`,
    [group, users[0], users])
  return group
}

/** Holds `group`'s line, runs `call` in another session (it must queue on the line), then locks the chats row. */
async function lineThenChatsRow(group: string, call: (client: Client) => Promise<unknown>) {
  const line = await connect(), other = await connect()
  const [linePid, otherPid] = await Promise.all([pidOf(line), pidOf(other)])
  await line.query('BEGIN')
  await line.query('SELECT chat.lock_lines(ARRAY[$1])', [group])
  await other.query('BEGIN')
  let settled: unknown
  const called = outcome(call(other).then(() => other.query('COMMIT'))).then((result) => (settled = result ?? 'committed', result))
  const deadline = Date.now() + 5000
  for (;;) {
    const { rows } = await admin.query<{ blocked: boolean }>('SELECT $2::integer=ANY(pg_blocking_pids($1::integer)) AS blocked', [otherPid, linePid])
    if (rows[0]!.blocked) break
    if (settled !== undefined || Date.now() > deadline) throw new Error(`RIG-FAIL: the call never queued behind the held line; it ended: ${String(settled)}`)
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  const held = outcome(line.query('SELECT 1 FROM chat.chats WHERE id=$1 FOR NO KEY UPDATE', [group]).then(() => line.query('COMMIT')))
  const outcomes = { held: await held, called: await called }
  console.info(JSON.stringify(outcomes))
  if (outcomes.held) await line.query('ROLLBACK')
  if (outcomes.called) await other.query('ROLLBACK')
  return outcomes
}

beforeAll(async () => {
  const parsed = new URL(url)
  if (!['postgres:', 'postgresql:'].includes(parsed.protocol) || !['localhost', '127.0.0.1', '[::1]', '::1'].includes(parsed.hostname)) {
    throw new Error('chatsRowAfterLine2284 requires a disposable loopback PostgreSQL database')
  }
  admin = await connect()
  users = Array.from({ length: 3 }, () => randomUUID()).sort()
  await admin.query(`INSERT INTO auth.users(id,email) SELECT id::uuid, id || '@chats-after-line.invalid' FROM unnest($1::text[]) id`, [users])
  await admin.query(`INSERT INTO identity.users(id,type,display_name) SELECT id,'human','chats after line' FROM unnest($1::text[]) id ON CONFLICT(id) DO NOTHING`, [users])
})
afterAll(async () => {
  await admin.query('DELETE FROM chat.chats WHERE id=ANY($1::text[])', [groups])
  await admin.query('DELETE FROM chat.file_blob_uploads WHERE uploader=ANY($1::text[])', [users])
  await admin.query('DELETE FROM auth.users WHERE id=ANY($1::uuid[])', [users])
  await admin.query('DELETE FROM chat.account_revision_heads WHERE user_id=ANY($1::text[])', [users])
  await Promise.all(clients.map((client) => client.end()))
})

describe('#2284 the line before the chats row', () => {
  const [owner, member] = [() => users[0]!, () => users[1]!]
  const cases: Array<[string, (group: string) => Promise<(client: Client) => Promise<unknown>>]> = [
    ['a file send (attachment_commit → attachment_place)', async () => {
      const key = `staging/${owner()}/${randomUUID()}`
      await admin.query('SET ROLE service_role')
      await admin.query("SELECT * FROM chat.file_blob_register($1,$2,$3,32,'text/plain',NULL,NULL)", [owner(), key, createHash('sha256').update(key).digest('hex')])
      await admin.query('RESET ROLE')
      return (client) => asUser(client, owner()).then(() =>
        client.query("SELECT * FROM chat.attachment_commit($1,$2,$3,$4,'line.txt')", [key, randomUUID(), groups.at(-1), owner()]))
    }],
    ['a group change (update_group_as)', async (group) => (client) => asUser(client, owner()).then(() =>
      client.query('SELECT chat.update_group_as($1,$2,$3)', [group, { description: 'line before the row' }, owner()]))],
    ['a role change (set_group_member_role_as)', async (group) => (client) => asUser(client, owner()).then(() =>
      client.query("SELECT chat.set_group_member_role_as($1,$2,'admin',$3)", [group, member(), owner()]))],
    ['a member removal (remove_group_member_as)', async (group) => (client) => asUser(client, owner()).then(() =>
      client.query('SELECT chat.remove_group_member_as($1,$2,$3)', [group, member(), owner()]))],
    ['an owner transfer (transfer_group_owner_as)', async (group) => (client) => asUser(client, owner()).then(() =>
      client.query('SELECT chat.transfer_group_owner_as($1,$2,$3)', [group, member(), owner()]))],
    ['archiving a group (archive_group_as)', async (group) => (client) => asUser(client, owner()).then(() =>
      client.query('SELECT chat.archive_group_as($1,$2)', [group, owner()]))],
    ['restoring a group (restore_group_as)', async (group) => {
      await admin.query('BEGIN')
      await asUser(admin, owner())
      await admin.query('SELECT chat.archive_group_as($1,$2)', [group, owner()])
      await admin.query('COMMIT')
      return (client) => asUser(client, owner()).then(() => client.query('SELECT chat.restore_group_as($1,$2)', [group, owner()]))
    }],
    ['a join through the public link (join_public_group → the new member\'s agent-flood rule)', async (group) => {
      const joiner = users[2]!
      await admin.query('DELETE FROM chat.chat_members WHERE chat_id=$1 AND user_id=$2', [group, joiner])
      const { rows: [link] } = await admin.query<{ public_id: number; join_token: string }>(
        "UPDATE chat.chats SET join_token=$2, invite_link_enabled=true, join_mode='open' WHERE id=$1 RETURNING public_id, join_token", [group, randomUUID()])
      return (client) => asUser(client, joiner).then(() => client.query('SELECT * FROM chat.join_public_group($1,$2)', [link!.public_id, link!.join_token]))
    }],
    ['a deleted message\'s last-message recompute (recompute_chat_last_message)', async (group) => (client) =>
      client.query('SELECT chat.recompute_chat_last_message($1)', [group])],
  ]
  for (const [name, prepare] of cases) {
    it(name, async () => {
      const group = await newGroup()
      const call = await prepare(group)
      expect(await lineThenChatsRow(group, call)).toEqual({ held: null, called: null })
    })
  }
})
