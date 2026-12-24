import { createHash, randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

// The interleaving behind the production 40P01s of 2026-12-15/16. An agent's read receipt (identity.mark_read_on_deliver)
// and a file's bytes settling (chat.file_blob_settle -> chat.file_pending_changed) hit the same attachment message,
// both in COMMIT. file_pending_changed (through mark_message_changed) wrote the message's message_events row at statement
// time. A receipt whose read position cannot advance (an earlier message from someone else is still unread) takes no line
// lock: it only records the receipt, and at commit it locked the conversation's chat_event_heads row and then waited for
// that row; the settle's commit then waited for the heads row. (A receipt that advances the position takes the line in
// the chat_members update and queues behind the settle before its commit.) The fix numbers a marked message only at
// commit, after the heads row, like every other change.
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
const outcome = (run: Promise<unknown>) => run.then(() => null, (error: { code?: string; message?: string }) => error.code ?? error.message ?? 'error')
const ev = async (message: string) =>
  (await admin.query<{ ev: string | null }>('SELECT ev FROM chat.message_events WHERE message_id=$1', [message])).rows[0]?.ev ?? null

beforeAll(async () => {
  const parsed = new URL(url)
  if (!['postgres:', 'postgresql:'].includes(parsed.protocol) || !['localhost', '127.0.0.1', '[::1]', '::1'].includes(parsed.hostname)) {
    throw new Error('fileSettleReceiptDeadlock requires a disposable loopback PostgreSQL database')
  }
  admin = await connect()
  users = Array.from({ length: 2 }, () => randomUUID()).sort()
  group = randomUUID()
  await admin.query(`INSERT INTO auth.users(id,email) SELECT id::uuid, id || '@settle-receipt.invalid' FROM unnest($1::text[]) id`, [users])
  await admin.query(`INSERT INTO identity.users(id,type,display_name) SELECT id,'human','settle receipt' FROM unnest($1::text[]) id ON CONFLICT(id) DO NOTHING`, [users])
  await admin.query(`INSERT INTO chat.chats(id,kind,name,creator_user_id) VALUES ($1,'group','settle receipt',$2)`, [group, users[0]])
  await admin.query(`INSERT INTO chat.chat_members(chat_id,user_id,role) SELECT $1,id,CASE WHEN id=$2 THEN 'owner' ELSE 'member' END FROM unnest($3::text[]) id`, [group, users[0], users])
})
afterAll(async () => {
  await admin.query('DELETE FROM chat.chats WHERE id=$1', [group])
  await admin.query('DELETE FROM auth.users WHERE id=ANY($1::uuid[])', [users])
  await admin.query('DELETE FROM chat.account_revision_heads WHERE user_id=ANY($1::text[])', [users])
  await Promise.all(clients.map((client) => client.end()))
})

describe('a read receipt and the settling of the bytes of the same attachment, both committing', () => {
  it('both commit, and the message takes one new ev for each', async () => {
    const [sender, reader] = [users[0]!, users[1]!]
    const key = `staging/${sender}/${randomUUID()}`, message = randomUUID()
    // An earlier message the reader has not read holds the reader's read position, as for the production receipts.
    await admin.query("INSERT INTO chat.messages(id,chat_id,sender_user_id,content,content_type) VALUES ($1,$2,$3,'earlier','text')", [randomUUID(), group, sender])
    await admin.query('SET ROLE service_role')
    await admin.query("SELECT * FROM chat.file_blob_register($1,$2,$3,32,'image/png',NULL,NULL)", [sender, key, createHash('sha256').update(key).digest('hex')])
    await admin.query('RESET ROLE')
    await admin.query('BEGIN')
    await admin.query('SET LOCAL ROLE authenticated')
    await admin.query("SELECT set_config('request.jwt.claims',$1,true)", [JSON.stringify({ sub: sender, role: 'authenticated' })])
    await admin.query("SELECT * FROM chat.attachment_commit($1,$2,$3,$4,'settle-receipt.png')", [key, message, group, sender])
    await admin.query('COMMIT')
    const { rows: [file] } = await admin.query<{ blob: string }>(`SELECT COALESCE(m.file_blob_id, w.blob_id) AS blob
      FROM chat.messages m LEFT JOIN chat.workspace_items w ON w.id=m.file_item_id WHERE m.id=$1`, [message])
    expect(file?.blob).toBeTruthy()
    const position = async () => (await admin.query('SELECT last_read_seq FROM chat.chat_members WHERE chat_id=$1 AND user_id=$2', [group, reader])).rows
    const held = await position()
    const before = await ev(message)
    expect(before).not.toBeNull()

    const settle = await connect(), receipt = await connect()
    const [settlePid, receiptPid] = await Promise.all([pidOf(settle), pidOf(receipt)])
    // The settle marks the message changed (its statement-time part), then stays open as the RPC's transaction does.
    await settle.query('BEGIN')
    await settle.query('SELECT chat.file_pending_changed($1)', [file!.blob])
    // The receipt, as the agent host sends it through the Data API: its own transaction, committed right away.
    await receipt.query('BEGIN')
    await receipt.query('SET LOCAL ROLE authenticated')
    await receipt.query("SELECT set_config('request.jwt.claims',$1,true)", [JSON.stringify({ sub: reader, role: 'authenticated' })])
    await receipt.query('SELECT identity.mark_read_on_deliver($1,$2,$3)', [group, message, reader])
    let receiptDone = false
    const receipted = outcome(receipt.query('COMMIT')).finally(() => { receiptDone = true })
    // Before the fix the receipt's COMMIT waits for the settle here (it holds the heads row and wants the message's row).
    const deadline = Date.now() + 5000
    let waited = false
    while (!receiptDone && Date.now() < deadline) {
      const { rows } = await admin.query<{ blocked: boolean }>('SELECT $2::integer=ANY(pg_blocking_pids($1::integer)) AS blocked', [receiptPid, settlePid])
      if (rows[0]!.blocked) { waited = true; break }
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
    if (!receiptDone && !waited) throw new Error('RIG-FAIL: the receipt neither committed nor waited for the settle')
    const settled = outcome(settle.query('COMMIT'))
    const outcomes = { receipted: await receipted, settled: await settled, receiptWaitedForSettle: waited }
    console.info(JSON.stringify(outcomes))
    expect(outcomes).toEqual({ receipted: null, settled: null, receiptWaitedForSettle: false })
    expect((await admin.query('SELECT status FROM chat.message_deliveries WHERE message_id=$1 AND device_id=$2', [message, `gugu-agent:${reader}`])).rows)
      .toEqual([{ status: 'read' }])
    expect(await position()).toEqual(held)
    expect(Number(await ev(message))).toBe(Number(before) + 2)
    expect((await admin.query('SELECT count(*)::int AS n FROM chat.message_marks')).rows[0]).toEqual({ n: 0 })
  })
})
