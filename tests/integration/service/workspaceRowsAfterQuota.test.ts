import { randomBytes, randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

// An image's bytes settling (chat.file_blob_settle) against another change to the same folder item, in one group.
// Settle takes the quota admission, then the group's line (file_pending_changed), then moves the folder row to the
// settled bytes. A row change publishes a workspace revision from its AFTER trigger, which takes the line: so a writer
// that locked the row first and waited for the line, against the settle holding the line and waiting for the row, was
// 40P01 (shared backend 2026-12-05 02:35:40Z, file_blob_settle against file_preview_offer for the same image).
// The settling transaction holds the quota and the line here exactly as settle holds them before its folder rows; the
// other change starts, queues behind it, and then the settle runs. Both must commit. Every change that locks a folder row
// takes the quota admission first (#359), so it queues there holding nothing.
interface Client {
  connect(): Promise<void>
  end(): Promise<void>
  query<Row = Record<string, unknown>>(sql: string, values?: unknown[]): Promise<{ rows: Row[] }>
}
const { Client: PgClient } = createRequire(import.meta.url)('pg') as { Client: new (config: { connectionString: string }) => Client }
const url = (process.env.GUGU_INTEGRATION_DATABASE_URL ?? process.env.GUGU_DATABASE_URL ?? '').trim()
// What a settle takes first: the uploader's content lock.
const CONTENT = "SELECT pg_advisory_xact_lock(hashtextextended('gugu:file-content:'||$1,0))"
const settings = {
  inventory_ready: true, storage_global_bytes: 100000, storage_account_bytes: 100000, storage_group_bytes: 100000,
  download_global_bytes: 100000, download_account_bytes: 100000, download_group_bytes: 100000,
  upload_permit_seconds: 120, upload_edge_seconds: 400, upload_sign_seconds: 900, upload_inflight_seconds: 600, sign_window_seconds: 60,
  sign_account_count: 100, sign_group_count: 100, file_max_bytes: 10000,
}
const clients: Client[] = []
let admin: Client
let sender: string, group: string, limits: unknown

async function connect(): Promise<Client> {
  const client = new PgClient({ connectionString: url })
  await client.connect()
  clients.push(client)
  await client.query("SET statement_timeout = '10s'")
  return client
}
const pidOf = async (client: Client) => (await client.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0]!.pid
async function blockedBy(pid: number, blocker: number, done: () => unknown, what: string): Promise<void> {
  const deadline = Date.now() + 5000
  while (Date.now() < deadline) {
    const { rows } = await admin.query<{ blocked: boolean }>('SELECT $2::integer=ANY(pg_blocking_pids($1::integer)) AS blocked', [pid, blocker])
    if (rows[0]!.blocked) return
    if (done() !== undefined) throw new Error(`RIG-FAIL: ${what}: it finished first with ${String(done())}`)
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  throw new Error(`RIG-FAIL: ${what}`)
}
const outcome = (run: Promise<unknown>) => run.then(() => null, (error: { code?: string; message?: string }) => error.code ?? error.message ?? 'error')
async function asSender<T>(run: () => Promise<T>): Promise<T> {
  await admin.query('BEGIN')
  await admin.query('SET LOCAL ROLE authenticated')
  await admin.query("SELECT set_config('request.jwt.claims',$1,true)", [JSON.stringify({ sub: sender, role: 'authenticated' })])
  const result = await run()
  await admin.query('COMMIT')
  return result
}

/** The new client's image send: a permit, its declaration and the message, before any byte; and the image's preview. */
async function declaredImage() {
  const digest = randomBytes(32).toString('hex'), message = randomUUID()
  const key = await asSender(async () => {
    const permit = (await admin.query<{ r: { staging_key: string } }>('SELECT chat.file_managed_upload_as($1,$2,$3,60) AS r', [randomUUID(), group, sender])).rows[0]!.r.staging_key
    await admin.query('SELECT chat.attachment_declare($1,$2,60,$3,800,600,NULL)', [permit, digest, 'image/png'])
    await admin.query(`SELECT * FROM chat.attachment_commit(p_staging_key=>$1,p_message_id=>$2,p_chat_id=>$3,p_sender_user_id=>$4,
      p_file_name=>'photo.png',p_to_user_ids=>'{}',p_is_whisper=>false)`, [permit, message, group, sender])
    return permit
  })
  const preview = await asSender(async () =>
    (await admin.query<{ r: { staging_key: string } }>("SELECT chat.file_managed_upload_as($1,NULL,$2,40,'image/webp') AS r", [randomUUID(), sender])).rows[0]!.r.staging_key)
  await admin.query("SELECT * FROM chat.file_blob_register($1,$2,$3,40,'image/webp')", [sender, preview, randomBytes(32).toString('hex')])
  await admin.query('SELECT chat.file_managed_upload_registered($1,$2)', [preview, sender])
  const { rows: [item] } = await admin.query<{ id: string; pending: boolean }>(`SELECT w.id, b.bucket_id='pending' AS pending
    FROM chat.messages m JOIN chat.workspace_items w ON w.id=m.file_item_id JOIN chat.file_blobs b ON b.id=w.blob_id WHERE m.id=$1`, [message])
  expect(item).toMatchObject({ pending: true })
  return { key, digest, preview, item: item!.id }
}

/** Settle holds the quota and the line; `change` starts and queues; then settle moves the folder row and commits. */
async function race(image: { key: string; digest: string }, change: (client: Client) => Promise<unknown>) {
  const settle = await connect(), other = await connect()
  const [settlePid, otherPid] = await Promise.all([pidOf(settle), pidOf(other)])
  try {
    await settle.query('BEGIN')
    await settle.query(CONTENT, [sender])
    await settle.query('SELECT chat.lock_lines(ARRAY[$1])', [group])
    await other.query('BEGIN')
    let finished: unknown
    const changed = outcome(change(other).then(() => other.query('COMMIT'))).then((result) => (finished = result ?? 'committed', result))
    await blockedBy(otherPid, settlePid, () => finished, 'the other change never queued behind the settling transaction')
    // Which lock it waits for: an advisory one (content or line) holding no file row, not the settle's transaction.
    const { rows: [waiting] } = await admin.query<{ locktype: string }>('SELECT locktype FROM pg_locks WHERE pid=$1 AND NOT granted', [otherPid])
    const settled = outcome(settle.query("SELECT chat.file_blob_settle($1,$2,$2,$3,60,'image/png',4,3,NULL)", [sender, image.key, image.digest])
      .then(() => settle.query('COMMIT')))
    const outcomes = { settled: await settled, changed: await changed }
    console.info(JSON.stringify(outcomes))
    return { ...outcomes, waiting: waiting?.locktype }
  } finally {
    await Promise.all([settle, other].map((client) => client.query('ROLLBACK').catch(() => undefined)))
  }
}

beforeAll(async () => {
  const parsed = new URL(url)
  if (!['postgres:', 'postgresql:'].includes(parsed.protocol) || !['localhost', '127.0.0.1', '[::1]', '::1'].includes(parsed.hostname)) {
    throw new Error('workspaceRowsAfterQuota requires a disposable loopback PostgreSQL database')
  }
  admin = await connect()
  sender = randomUUID()
  group = randomUUID()
  await admin.query(`INSERT INTO auth.users(id,aud,role,email,raw_app_meta_data,raw_user_meta_data,created_at,updated_at)
    VALUES($1,'authenticated','authenticated',$2,'{"provider":"email"}','{}',now(),now())`, [sender, `${sender}@rows-after-quota.invalid`])
  await admin.query("INSERT INTO identity.users(id,type,display_name) VALUES($1,'human','rows after quota') ON CONFLICT(id) DO NOTHING", [sender])
  await admin.query("INSERT INTO chat.chats(id,kind,name,creator_user_id) VALUES($1,'group','rows after quota',$2)", [group, sender])
  await admin.query("INSERT INTO chat.chat_members(chat_id,user_id,role) VALUES($1,$2,'owner')", [group, sender])
  limits = (await admin.query<{ settings: unknown }>("SELECT settings FROM chat.file_transfer_limits WHERE scope='global' AND scope_id='*'")).rows[0]?.settings ?? null
  const usage = async (kind: string) => Number((await admin.query<{ n: string }>("SELECT chat.file_transfer_usage($1,'global','*') AS n", [kind])).rows[0]!.n)
  await admin.query(`INSERT INTO chat.file_transfer_limits(scope,scope_id,settings) VALUES('global','*',$1)
    ON CONFLICT(scope,scope_id) DO UPDATE SET settings=EXCLUDED.settings`,
  [{ ...settings, storage_global_bytes: await usage('upload') + settings.storage_global_bytes, download_global_bytes: await usage('download') + settings.download_global_bytes }])
})
afterAll(async () => {
  if (limits === null) await admin.query("DELETE FROM chat.file_transfer_limits WHERE scope='global' AND scope_id='*'")
  else await admin.query("UPDATE chat.file_transfer_limits SET settings=$1 WHERE scope='global' AND scope_id='*'", [limits])
  await admin.query('DELETE FROM chat.chats WHERE id=$1', [group])
  await admin.query('DELETE FROM chat.account_revision_heads WHERE user_id=$1', [sender])
  await Promise.all(clients.map((client) => client.end()))
})

describe('a file settling against another change to its folder item', () => {
  it('the image\'s own preview offer queues behind the settle, and both commit', async () => {
    const image = await declaredImage()
    const result = await race(image, (c) => c.query('SELECT chat.file_preview_offer($1,$2,$3)', [sender, image.preview, image.digest]))
    expect(result).toEqual({ settled: null, changed: null, waiting: 'advisory' })
    const { rows: [item] } = await admin.query<{ preview: boolean }>('SELECT preview_blob_id IS NOT NULL AS preview FROM chat.workspace_items WHERE id=$1', [image.item])
    expect(item).toEqual({ preview: true })
  })

  it('a metadata write to the item queues behind the settle, and both commit', async () => {
    const image = await declaredImage()
    const result = await race(image, (c) => c.query("SELECT chat.workspace_set_metadata($1,'line_probe','{\"seen\":true}')", [image.item]))
    expect(result).toEqual({ settled: null, changed: null, waiting: 'advisory' })
  })

  it('a move through workspace_item_for queues behind the settle, and both commit', async () => {
    const image = await declaredImage()
    const result = await race(image, async (c) => {
      await c.query("SELECT set_config('request.jwt.claims',$1,true)", [JSON.stringify({ sub: sender, role: 'authenticated' })])
      await c.query("SELECT * FROM chat.workspace_move_as($1,$2,NULL,'moved.png')", [image.item, sender])
    })
    expect(result).toEqual({ settled: null, changed: null, waiting: 'advisory' })
  })

  it('a message about the settling file queues behind the settle, and both commit', async () => {
    const image = await declaredImage()
    const result = await race(image, (c) => c.query(`INSERT INTO chat.messages(id,chat_id,sender_user_id,content_type,content,file_item_id)
      VALUES($1,$2,$3,'attachment',chat.workspace_item_envelope($4),$4)`, [randomUUID(), group, sender, image.item]))
    expect(result).toEqual({ settled: null, changed: null, waiting: 'advisory' })
  })
})
