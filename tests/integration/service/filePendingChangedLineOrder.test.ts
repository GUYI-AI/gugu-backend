import { createHash, randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

// A file's bytes settling (chat.file_blob_settle -> chat.file_pending_changed) and a reaction to a message about that file,
// in one group. Every journaled change takes the group's line lock at statement time and numbers its messages at commit
// (chat_event_numbers, 20261201141000). file_pending_changed wrote the message's message_events row first and took the line
// lock after it, so a reaction already holding the line waited at COMMIT for that row while the settle waited for the line:
// 40P01 (seen on the shared backend 2026-12-03 08:07:42Z, file_blob_settle against a COMMIT). Holding the line in the
// reacting transaction parks file_pending_changed exactly where the production interleaving had it.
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

beforeAll(async () => {
  const parsed = new URL(url)
  if (!['postgres:', 'postgresql:'].includes(parsed.protocol) || !['localhost', '127.0.0.1', '[::1]', '::1'].includes(parsed.hostname)) {
    throw new Error('filePendingChangedLineOrder requires a disposable loopback PostgreSQL database')
  }
  admin = await connect()
  users = Array.from({ length: 2 }, () => randomUUID()).sort()
  group = randomUUID()
  await admin.query(`INSERT INTO auth.users(id,email) SELECT id::uuid, id || '@line-order.invalid' FROM unnest($1::text[]) id`, [users])
  await admin.query(`INSERT INTO identity.users(id,type,display_name) SELECT id,'human','line order' FROM unnest($1::text[]) id ON CONFLICT(id) DO NOTHING`, [users])
  await admin.query(`INSERT INTO chat.chats(id,kind,name,creator_user_id) VALUES ($1,'group','line order',$2)`, [group, users[0]])
  await admin.query(`INSERT INTO chat.chat_members(chat_id,user_id,role) SELECT $1,id,CASE WHEN id=$2 THEN 'owner' ELSE 'member' END FROM unnest($3::text[]) id`, [group, users[0], users])
})
afterAll(async () => {
  await admin.query('DELETE FROM chat.chats WHERE id=$1', [group])
  await admin.query('DELETE FROM auth.users WHERE id=ANY($1::uuid[])', [users])
  await admin.query('DELETE FROM chat.account_revision_heads WHERE user_id=ANY($1::text[])', [users])
  await Promise.all(clients.map((client) => client.end()))
})

describe('file bytes settling vs a change to a message about the file', () => {
  it('file_pending_changed queues behind a reaction holding the line, and both commit', async () => {
    const [sender, reactor] = [users[0]!, users[1]!]
    const key = `staging/${sender}/${randomUUID()}`, message = randomUUID()
    await admin.query('SET ROLE service_role')
    await admin.query("SELECT * FROM chat.file_blob_register($1,$2,$3,32,'text/plain',NULL,NULL)", [sender, key, createHash('sha256').update(key).digest('hex')])
    await admin.query('RESET ROLE')
    await admin.query('BEGIN')
    await admin.query('SET LOCAL ROLE authenticated')
    await admin.query("SELECT set_config('request.jwt.claims',$1,true)", [JSON.stringify({ sub: sender, role: 'authenticated' })])
    await admin.query("SELECT * FROM chat.attachment_commit($1,$2,$3,$4,'line-order.txt')", [key, message, group, sender])
    await admin.query('COMMIT')
    const { rows: [file] } = await admin.query<{ blob: string }>(`SELECT COALESCE(m.file_blob_id, w.blob_id) AS blob
      FROM chat.messages m LEFT JOIN chat.workspace_items w ON w.id=m.file_item_id WHERE m.id=$1`, [message])
    expect(file?.blob).toBeTruthy()

    const react = await connect(), settle = await connect()
    const [reactPid, settlePid] = await Promise.all([pidOf(react), pidOf(settle)])
    await react.query('BEGIN')
    await react.query('SELECT chat.lock_lines(ARRAY[$1])', [group])
    await react.query("INSERT INTO chat.message_reactions(message_id,user_id,emoji) VALUES ($1,$2,'+1')", [message, reactor])
    await settle.query('BEGIN')
    const settled = outcome(settle.query('SELECT chat.file_pending_changed($1)', [file!.blob]).then(() => settle.query('COMMIT')))
    await blockedBy(settlePid, reactPid, 'file_pending_changed never queued behind the held line')
    const reacted = outcome(react.query('COMMIT'))
    const outcomes = { reacted: await reacted, settled: await settled }
    console.info(JSON.stringify(outcomes))
    if (outcomes.settled) await settle.query('ROLLBACK')
    expect(outcomes).toEqual({ reacted: null, settled: null })
    // Both changes are numbered: the reaction's commit, then the file state's, each a newer ev than the message's own.
    const { rows } = await admin.query<{ ev: string | null }>('SELECT ev FROM chat.message_events WHERE message_id=$1', [message])
    expect(rows).toHaveLength(1)
    expect(rows[0]!.ev).not.toBeNull()
  })
})
