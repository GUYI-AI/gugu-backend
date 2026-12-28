// Uploads and file sends of one account do not queue behind another's (20261226182600_file_quota_counters): the
// installation-wide quota lock is gone, usage is a ledger kept by the storage and reference rows, and only admission
// takes turns, per scope. These transactions commit: their competitors must see them.
import { randomBytes, randomUUID } from 'node:crypto'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

const url = process.env.GUGU_INTEGRATION_DATABASE_URL ?? ''
const settings = {
  inventory_ready: true, storage_global_bytes: 1_000_000, storage_account_bytes: 1_000_000, storage_group_bytes: 1_000_000,
  download_global_bytes: 1_000_000, download_account_bytes: 1_000_000, download_group_bytes: 1_000_000,
  file_max_bytes: 10_000, upload_permit_seconds: 120, upload_edge_seconds: 400, upload_sign_seconds: 900,
  upload_inflight_seconds: 600, sign_window_seconds: 60, sign_account_count: 100_000, sign_group_count: 100_000,
}
const clients: pg.Client[] = []
let admin: pg.Client
let previous: unknown
const users: string[] = [], chats: string[] = []

async function connect(name = 'file-quota-counters') {
  const client = new pg.Client({ connectionString: url, application_name: name })
  await client.connect()
  clients.push(client)
  await client.query("SET statement_timeout = '20s'")
  return client
}
type Role = 'authenticated' | 'service_role' | 'superuser'
async function begin(client: pg.Client, actor: string, role: Role) {
  await client.query('BEGIN')
  if (role === 'superuser') return
  await client.query("SELECT set_config('request.jwt.claims',$1,true)", [JSON.stringify({ sub: actor, role })])
  await client.query(`SET LOCAL ROLE ${role}`)
}
/** One RPC, as the API makes it: its own transaction. */
async function call<T = Record<string, unknown>>(client: pg.Client, actor: string, role: Role, sql: string, args: unknown[] = []) {
  await begin(client, actor, role)
  try {
    const { rows } = await client.query(sql, args)
    await client.query('COMMIT')
    return rows as T[]
  } catch (error) {
    await client.query('ROLLBACK')
    throw error
  }
}
const hex = () => randomBytes(32).toString('hex')
async function account() {
  const id = randomUUID()
  users.push(id)
  await admin.query("INSERT INTO auth.users(id,aud,role,email,raw_app_meta_data,raw_user_meta_data,created_at,updated_at) VALUES($1,'authenticated','authenticated',$2,'{\"provider\":\"email\"}','{}',now(),now())", [id, id + '@quota-counters.invalid'])
  await admin.query("INSERT INTO identity.users(id,type,display_name) VALUES($1,'human','quota counters') ON CONFLICT(id) DO NOTHING", [id])
  return id
}
async function room(...members: string[]) {
  const id = randomUUID()
  chats.push(id)
  await admin.query("INSERT INTO chat.chats(id,kind,name,creator_user_id) VALUES($1,'group','quota counters',$2)", [id, members[0]])
  for (const [i, member] of [...new Set(members)].entries()) {
    await admin.query('INSERT INTO chat.chat_members(chat_id,user_id,role) VALUES($1,$2,$3)', [id, member, i ? 'member' : 'owner'])
  }
  return id
}
/** A managed upload up to registration: the receipt is ready to be sent. */
async function upload(client: pg.Client, user: string, chat: string, bytes = 7) {
  const [{ permit }] = await call<{ permit: { staging_key: string } }>(client, user, 'authenticated',
    'SELECT chat.file_managed_upload_as($1,$2,$3,$4) AS permit', [randomUUID(), chat, user, bytes])
  const key = permit.staging_key
  const [{ blob_id: blob }] = await call<{ blob_id: string }>(client, user, 'service_role',
    "SELECT * FROM chat.file_blob_register($1,$2,$3,$4,'application/octet-stream')", [user, key, hex(), bytes])
  await call(client, user, 'service_role', 'SELECT chat.file_managed_upload_registered($1,$2,NULL)', [key, user])
  return { key, blob }
}
const SEND = `SELECT id,file_item_id FROM chat.attachment_commit(p_staging_key=>$1,p_message_id=>$2,p_chat_id=>$3,
  p_sender_user_id=>$4,p_file_name=>$5)`
async function send(client: pg.Client, user: string, chat: string, key: string) {
  const message = randomUUID()
  const [row] = await call<{ file_item_id: string }>(client, user, 'authenticated', SEND, [key, message, chat, user, message + '.bin'])
  return { message, item: row!.file_item_id }
}
const usage = async (scope: 'global' | 'account' | 'group', id = '*') =>
  Number((await admin.query("SELECT chat.file_transfer_usage('upload',$1,$2) AS n", [scope, id])).rows[0].n)
/** What the ledger and the charges must always say: exactly what the storage and reference rows say. */
async function ledgerDrift() {
  const charges = await admin.query(`WITH wanted AS (
      SELECT * FROM chat.file_storage_wanted(ARRAY(SELECT id FROM chat.file_transfer_storage)))
    (SELECT 'missing' AS what, * FROM (SELECT * FROM wanted EXCEPT SELECT * FROM chat.file_storage_charges) m)
    UNION ALL (SELECT 'left', * FROM (SELECT * FROM chat.file_storage_charges EXCEPT SELECT * FROM wanted) l)`)
  const ledger = await admin.query(`SELECT * FROM
      (SELECT scope, scope_id, sum(bytes) AS charged FROM chat.file_storage_charges GROUP BY 1, 2) c
      FULL JOIN (SELECT scope, scope_id, sum(bytes) AS ledger FROM chat.file_storage_usage GROUP BY 1, 2) u USING (scope, scope_id)
     WHERE COALESCE(c.charged, 0) <> COALESCE(u.ledger, 0)`)
  return [...charges.rows, ...ledger.rows]
}
async function waitingOnLocks(name: string, count: number) {
  const end = Date.now() + 10_000
  while (Date.now() < end) {
    await admin.query('SELECT pg_stat_clear_snapshot()')
    const { rows } = await admin.query("SELECT pid FROM pg_stat_activity WHERE application_name=$1 AND wait_event_type='Lock'", [name])
    if (rows.length >= count) return
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  throw new Error(`RIG-FAIL: ${count} ${name} sessions never waited`)
}
async function limits(extra: Record<string, number> = {}) {
  await admin.query(`INSERT INTO chat.file_transfer_limits(scope,scope_id,settings) VALUES('global','*',$1)
    ON CONFLICT(scope,scope_id) DO UPDATE SET settings=EXCLUDED.settings`,
  [{ ...settings, storage_global_bytes: await usage('global') + settings.storage_global_bytes, ...extra }])
}

beforeAll(async () => {
  if (!['127.0.0.1', 'localhost', '[::1]'].includes(new URL(url).hostname)) throw new Error('Quota contracts require an isolated loopback database')
  admin = await connect('file-quota-admin')
  previous = (await admin.query("SELECT settings FROM chat.file_transfer_limits WHERE scope='global' AND scope_id='*'")).rows[0]?.settings
  await limits()
})
afterAll(async () => {
  if (!admin) return
  await admin.query('ROLLBACK')
  await admin.query('DELETE FROM chat.chats WHERE id=ANY($1::text[])', [chats])
  await admin.query('DELETE FROM chat.file_blob_uploads WHERE uploader=ANY($1::text[])', [users])
  await admin.query('DELETE FROM chat.file_transfer_uploads WHERE account_id=ANY($1::text[])', [users])
  await admin.query('DELETE FROM chat.file_transfer_reservations WHERE account_id=ANY($1::text[])', [users])
  await admin.query(`DELETE FROM chat.file_transfer_storage WHERE owner_account=ANY($1::text[])
    OR blob_id IN (SELECT id FROM chat.file_blobs WHERE created_by=ANY($1::text[]))`, [users])
  await admin.query('DELETE FROM chat.file_blobs WHERE created_by=ANY($1::text[])', [users])
  await admin.query('DELETE FROM auth.users WHERE id::text=ANY($1::text[])', [users])
  if (previous) await admin.query("UPDATE chat.file_transfer_limits SET settings=$1 WHERE scope='global' AND scope_id='*'", [previous])
  else await admin.query("DELETE FROM chat.file_transfer_limits WHERE scope='global' AND scope_id='*'")
  await Promise.all(clients.map(client => client.end()))
})

describe('accounts do not queue behind one another', () => {
  it('another account uploads and sends while a send is still open', async () => {
    await limits()
    const a = await account(), b = await account()
    const roomA = await room(a), roomB = await room(b)
    const open = await connect(), other = await connect()
    const first = await upload(open, a, roomA)
    await begin(open, a, 'authenticated')
    await open.query(SEND, [first.key, randomUUID(), roomA, a, 'held.bin'])
    try {
      await other.query("SET statement_timeout = '4s'")
      const second = await upload(other, b, roomB, 11)
      await send(other, b, roomB, second.key)
    } finally {
      await open.query('COMMIT')
    }
    expect(await usage('account', a)).toBe(7)
    expect(await usage('account', b)).toBe(11)
    expect(await ledgerDrift()).toEqual([])
  })
})

describe('admission still takes turns, and nothing is oversold', () => {
  async function contenders(body: (client: pg.Client, i: number) => Promise<unknown>) {
    const name = 'quota-contender-' + randomUUID().slice(0, 8)
    const eight = await Promise.all(Array.from({ length: 8 }, () => connect(name)))
    await admin.query("SELECT pg_advisory_lock(hashtextextended('gugu:file-quota:global:*',0))")
    const runs = eight.map((client, i) => body(client, i).then(value => ({ value }), (error: pg.DatabaseError) => ({ error })))
    try { await waitingOnLocks(name, 8) } finally {
      await admin.query("SELECT pg_advisory_unlock(hashtextextended('gugu:file-quota:global:*',0))")
    }
    return Promise.all(runs)
  }
  const reserve = (client: pg.Client, id: string, who: string, chat: string | null) =>
    client.query("SELECT id FROM chat.file_transfer_reserve($1,'upload',$2,$3,1,'contract')", [id, who, chat])
  const refused = (outcomes: Awaited<ReturnType<typeof contenders>>) =>
    outcomes.flatMap(o => 'error' in o ? [o.error.hint] : [])

  it.each(['global', 'account', 'group'] as const)('only three of eight win the last %s bytes', async scope => {
    const owner = await account(), shared = await room(owner)
    const others = await Promise.all(Array.from({ length: 8 }, () => account()))
    await limits(scope === 'global' ? { storage_global_bytes: await usage('global') + 3 } : { [`storage_${scope}_bytes`]: 3 })
    const before = await usage('global')
    const outcomes = await contenders((client, i) =>
      reserve(client, randomUUID(), scope === 'account' ? owner : others[i]!, scope === 'group' ? shared : null))
    expect(refused(outcomes)).toEqual(Array(5).fill(`file_transfer_${scope}_storage_full`))
    expect(await usage('global') - before).toBe(3)
    await admin.query("DELETE FROM chat.file_transfer_reservations WHERE account_id=ANY($1::text[]) AND subject='contract'", [[owner, ...others]])
    expect(await usage('global')).toBe(before)
  })

  it('eight retries of one upload permit hold its bytes once', async () => {
    await limits()
    const owner = await account(), id = randomUUID(), before = await usage('global')
    const outcomes = await contenders(client => reserve(client, id, owner, null))
    expect(refused(outcomes)).toEqual([])
    expect(await usage('global') - before).toBe(1)
    expect(await usage('account', owner)).toBe(1)
  })

  // A forward or a copy reaches the reference rows without a reservation: the reference itself is admitted.
  it.each(['account', 'group'] as const)('two references that each fit alone cannot both pass the %s cap', async scope => {
    await limits()
    const author = await account(), one = await account(), two = scope === 'account' ? one : await account()
    const source = await room(author), first = await room(one, two), second = scope === 'group' ? first : await room(one)
    const author1 = await connect()
    const blobs = [(await upload(author1, author, source, 5)).blob, (await upload(author1, author, source, 5)).blob]
    await limits({ [`storage_${scope}_bytes`]: 8 })
    const x = await connect(), name = 'quota-guard-' + randomUUID().slice(0, 8), y = await connect(name)
    await begin(x, one, 'superuser')
    await x.query('SELECT chat.file_transfer_track($1,$2,$3)', [blobs[0], first, one])
    // One account's two queue on its content lock; two accounts sharing a room queue on the room's admission.
    const racing = call(y, two, 'superuser', 'SELECT chat.file_transfer_track($1,$2,$3)', [blobs[1], second, two])
      .then(() => null, (error: pg.DatabaseError) => error.hint)
    try { await waitingOnLocks(name, 1) } finally { await x.query('COMMIT') }
    expect(await racing).toBe(`file_transfer_${scope}_storage_full`)
    expect(await usage(scope, scope === 'account' ? one : first)).toBe(5)
    expect(await ledgerDrift()).toEqual([])
  })

  it('expiry and collection give the room back', async () => {
    await limits()
    const owner = await account(), chat = await room(owner), client = await connect()
    const before = await usage('global')
    const file = await upload(client, owner, chat, 13)
    expect(await usage('account', owner)).toBe(13)
    expect(await usage('group', chat)).toBe(13)
    await admin.query('UPDATE chat.file_blob_uploads SET expires_at=now() WHERE staging_key=$1', [file.key])
    await admin.query(`UPDATE chat.file_transfer_storage_refs SET expires_at=now() WHERE chat_id=$1`, [chat])
    await admin.query('SELECT chat.file_transfer_expire(500)')
    await admin.query("UPDATE chat.file_blob_gc SET next_attempt_at=now()-interval '1 second' WHERE blob_id=$1", [file.blob])
    const claimed = (await admin.query('SELECT * FROM chat.file_blob_gc_claim(500,600)')).rows.find(row => row.blob_id === file.blob)
    expect(claimed, 'the collector takes the expired copy').toBeTruthy()
    await admin.query('SELECT chat.file_blob_gc_finish($1,$2)', [file.blob, claimed.claim_token])
    expect([await usage('account', owner), await usage('group', chat), await usage('global') - before]).toEqual([0, 0, 0])
    expect(await ledgerDrift()).toEqual([])
  })
})

// A folder delete queues many blobs for collection in one transaction: two of them must not take each other's rows.
describe('folder deletes over shared bytes', () => {
  it('two folders holding the same two files in opposite order are deleted one after the other', async () => {
    await limits()
    const owner = await account(), rooms = [await room(owner), await room(owner)], uploader = await connect()
    const [one, two, x, y] = await Promise.all([1, 2, 3, 4].map(async () => (await upload(uploader, owner, rooms[0]!)).blob))
    const folders: string[] = []
    for (const [i, blobs] of [[one, x, two], [two, y, one]].entries()) {
      const { rows: [folder] } = await admin.query(`INSERT INTO chat.workspace_items(chat_id,kind,filename,created_by)
        VALUES($1,'folder',$2,$3) RETURNING id`, [rooms[i], 'shared-' + i, owner])
      folders.push(folder.id)
      for (const [n, blob] of blobs.entries()) {
        await admin.query(`INSERT INTO chat.workspace_items(chat_id,parent_id,kind,filename,content_type,size_bytes,blob_id,created_by)
          VALUES($1,$2,'file',$3,'application/octet-stream',7,$4,$5)`, [rooms[i], folder.id, n + '.bin', blob, owner])
      }
    }
    // Each delete stops at its middle file, holding the first one's collection row.
    const barrier = await connect(), name = 'quota-folders-' + randomUUID().slice(0, 8)
    await admin.query(`INSERT INTO chat.file_blob_gc(blob_id,next_attempt_at) VALUES($1,now()),($2,now())
      ON CONFLICT(blob_id) DO NOTHING`, [x, y])
    await barrier.query('BEGIN')
    await barrier.query('SELECT 1 FROM chat.file_blob_gc WHERE blob_id=ANY($1::uuid[]) FOR UPDATE', [[x, y]])
    const deletes: Promise<string | undefined>[] = []
    try {
      for (const [i, folder] of folders.entries()) {
        const client = await connect(name)
        deletes.push(call(client, owner, 'authenticated', 'SELECT id FROM chat.workspace_delete_as($1,$2)', [folder, owner])
          .then(() => undefined, (error: pg.DatabaseError) => error.code))
        await waitingOnLocks(name, i + 1)
      }
    } finally { await barrier.query('COMMIT') }
    expect(await Promise.all(deletes)).toEqual([undefined, undefined])
  })
})

// Every writer the old lock used to line up, at once, over files and rooms they share. A deadlock is a failure.
describe('mixed file work by several accounts at once', () => {
  it('never deadlocks and leaves the ledger equal to the rows', async () => {
    await limits()
    const people = await Promise.all(Array.from({ length: 4 }, () => account()))
    const rooms = [await room(...people), await room(...people), await room(...[...people].reverse())]
    const sent: { message: string; item: string; chat: string; by: string }[] = []
    const pick = <T,>(list: T[]) => list[Math.floor(Math.random() * list.length)]!
    const failures = new Map<string, number>()
    const done = new Map<string, number>()
    const digests = new Map(people.map(person => [person, [hex(), hex()]]))

    const work: Record<string, (c: pg.Client, me: string) => Promise<unknown>> = {
      async send(c, me) {
        const chat = pick(rooms)
        const file = await upload(c, me, chat)
        sent.push({ ...await send(c, me, chat, file.key), chat, by: me })
      },
      // The sender's message goes first and the bytes are hashed later: settling repoints it wherever it went.
      async declareThenSettle(c, me) {
        const chat = pick(rooms), digest = pick(digests.get(me)!), message = randomUUID()
        const [{ permit }] = await call<{ permit: { staging_key: string } }>(c, me, 'authenticated',
          'SELECT chat.file_managed_upload_as($1,$2,$3,7) AS permit', [randomUUID(), chat, me])
        const key = permit.staging_key
        await call(c, me, 'authenticated', "SELECT chat.attachment_declare($1,$2,7,'application/octet-stream')", [key, digest])
        const [row] = await call<{ file_item_id: string }>(c, me, 'authenticated', SEND, [key, message, chat, me, message + '.bin'])
        sent.push({ message, item: row!.file_item_id, chat, by: me })
        await work.forward!(c, pick(people))
        await call(c, me, 'service_role', "SELECT chat.file_blob_settle($1,$2,$2,$3,7,'application/octet-stream')", [me, key, digest])
      },
      async direct(c, me) {
        const chat = pick(rooms), digest = pick(digests.get(me)!)
        const [{ r }] = await call<{ r: { status: string; staging_key: string } }>(c, me, 'authenticated',
          'SELECT chat.file_managed_upload_direct_as($1,$2,$3,7,$4,$5) AS r', [randomUUID(), chat, me, 'application/octet-stream', digest])
        if (r.status === 'upload') {
          await call(c, me, 'service_role', "SELECT * FROM chat.file_blob_register($1,$2,$3,7,'application/octet-stream')", [me, r.staging_key, digest])
          await call(c, me, 'service_role', 'SELECT chat.file_managed_upload_registered($1,$2,NULL)', [r.staging_key, me])
        }
        sent.push({ ...await send(c, me, chat, r.staging_key), chat, by: me })
      },
      async forward(c, me) {
        const source = pick(sent)
        if (!source) return
        const chat = pick(rooms), message = randomUUID()
        const [row] = await call<{ file_item_id: string }>(c, me, 'authenticated',
          'SELECT * FROM chat.attachment_forward(p_source_message_id=>$1,p_message_id=>$2,p_chat_id=>$3,p_sender_user_id=>$4)',
          [source.message, message, chat, me])
        sent.push({ message, item: row!.file_item_id, chat, by: me })
      },
      async several(c, me) {
        const [one, two] = [pick(sent), pick(sent)]
        if (!one || !two) return
        const group = randomUUID(), files = [one, two].map(source => ({ op: 'forward', p_source_message_id: source.message,
          p_message_id: randomUUID(), p_chat_id: pick(rooms), p_sender_user_id: me, p_send_group_id: group, p_send_group_size: 2 }))
        await call(c, me, 'authenticated', 'SELECT id FROM chat.attachment_send($1::jsonb,NULL)', [JSON.stringify(files)])
      },
      async replace(c, me) {
        const target = pick(sent)
        if (!target?.item) return
        const file = await upload(c, me, target.chat, 9)
        const at = (await admin.query('SELECT updated_at::text AS at FROM chat.workspace_items WHERE id=$1', [target.item])).rows[0]?.at
        if (!at) return
        await call(c, me, 'authenticated', `SELECT id FROM chat.attachment_commit(p_staging_key=>$1,p_message_id=>$2,p_chat_id=>$3,
          p_sender_user_id=>$4,p_file_name=>'replaced.bin',p_item_id=>$5,p_expected_updated_at=>$6::timestamptz)`,
        [file.key, randomUUID(), target.chat, me, target.item, at])
      },
      async keep(c, me) {
        const target = pick(sent)
        if (!target?.item) return
        await call(c, me, 'authenticated', 'SELECT chat.file_storage_mark_as($1,$2)',
          [JSON.stringify([{ item_id: target.item }]), pick(['temporary', 'permanent', 'release'])])
      },
      async remove(c, me) {
        const target = pick(sent)
        if (!target?.item) return
        await call(c, me, 'authenticated', 'SELECT id FROM chat.workspace_delete_as($1,$2)', [target.item, me])
      },
      async download(c, me) {
        const target = pick(sent)
        if (!target) return
        await call(c, me, 'authenticated', 'SELECT chat.file_transfer_download_as($1,$2,$3)',
          [{ message_id: target.message }, me, randomUUID()])
      },
      async copy(c, me) {
        const target = pick(sent)
        if (!target?.item) return
        await call(c, me, 'authenticated', 'SELECT id FROM chat.workspace_copy_as($1,$2,NULL,$3)', [target.item, me, randomUUID() + '.bin'])
      },
      async rename(c, me) {
        const target = pick(sent)
        if (!target?.item) return
        await call(c, me, 'authenticated', 'SELECT * FROM chat.workspace_move_as($1,$2,NULL,$3)', [target.item, me, randomUUID() + '.bin'])
      },
      async metadata(c, me) {
        const target = pick(sent)
        if (!target?.item) return
        await call(c, me, 'superuser', "SELECT chat.workspace_set_metadata($1,'probe','{\"seen\":true}')", [target.item])
      },
      // An image's preview: uploaded like any file, then offered to every item holding those bytes.
      async preview(c, me) {
        const chat = pick(rooms), digest = pick(digests.get(me)!)
        const preview = await upload(c, me, chat, 3)
        await call(c, me, 'service_role', 'SELECT chat.file_preview_offer($1,$2,$3)', [me, preview.key, digest])
      },
      // A text file sent before its bytes settles as a live document in the folder.
      async text(c, me) {
        const chat = pick(rooms), digest = hex(), message = randomUUID()
        const [{ permit }] = await call<{ permit: { staging_key: string } }>(c, me, 'authenticated',
          'SELECT chat.file_managed_upload_as($1,$2,$3,7) AS permit', [randomUUID(), chat, me])
        const key = permit.staging_key
        await call(c, me, 'authenticated', "SELECT chat.attachment_declare($1,$2,7,'text/plain')", [key, digest])
        const [row] = await call<{ file_item_id: string }>(c, me, 'authenticated', SEND, [key, message, chat, me, message + '.txt'])
        sent.push({ message, item: row!.file_item_id, chat, by: me })
        await call(c, me, 'service_role', "SELECT chat.file_blob_settle($1,$2,$2,$3,7,'text/plain',NULL,NULL,$4)",
          [me, key, digest, { text: 'quota', content_type: 'text/plain' }])
      },
      async collect(c, me) {
        await call(c, me, 'service_role', 'SELECT chat.file_transfer_expire(50)')
        const rows = await call<{ blob_id: string; claim_token: string }>(c, me, 'service_role', 'SELECT * FROM chat.file_blob_gc_claim(20,600)')
        for (const row of rows) await call(c, me, 'service_role', 'SELECT chat.file_blob_gc_finish($1,$2)', [row.blob_id, row.claim_token])
        await call(c, me, 'service_role', 'SELECT * FROM chat.file_upload_cleanup_claim(10,true)')
      },
    }
    const kinds = Object.keys(work)
    // Two connections per account: one account's own work runs at once too.
    await Promise.all([...people, ...people].map(async me => {
      const client = await connect('quota-mixed')
      await client.query("SET deadlock_timeout = '200ms'")
      for (let i = 0; i < 80; i++) {
        const kind = i < 4 ? 'send' : pick(kinds)
        try {
          await work[kind]!(client, me)
          done.set(kind, (done.get(kind) ?? 0) + 1)
        } catch (error) {
          const e = error as pg.DatabaseError
          const key = `${kind} ${e.code} ${e.hint ?? e.message.slice(0, 90)}`
          failures.set(key, (failures.get(key) ?? 0) + 1)
        }
      }
    }))
    console.info(JSON.stringify({ done: Object.fromEntries(done), refused: Object.fromEntries(failures) }, null, 1))
    expect([...failures.keys()].filter(key => / (40P01|40001|57014|55P03|23\d{3}|XX\d{3}) /.test(key))).toEqual([])
    for (const kind of kinds) expect(done.get(kind) ?? 0, kind + ' ran').toBeGreaterThan(0)
    expect(await ledgerDrift()).toEqual([])
  }, 300_000)
})
