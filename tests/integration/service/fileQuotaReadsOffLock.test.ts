// The quota readers, made cheap so the platform-wide quota lock is not held for slow reads (20261128153400):
// file_transfer_usage answers the same numbers as before. (Its sibling file_temporary_expire went with temporary transfers,
// 20261203100000.)
import { randomUUID } from 'node:crypto'
import pg from 'pg'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'

const url = process.env.GUGU_INTEGRATION_DATABASE_URL ?? ''
let db: pg.Client
const value = async (sql: string, args: unknown[] = []) => (await db.query(sql, args)).rows[0].v

// file_transfer_usage as it was before the rewrite (20261120120000), one statement with the same inputs.
const PREDECESSOR = `WITH a AS (SELECT $1::text AS kind, $2::text AS scope, $3::text AS id,
    (date_trunc('month',now() AT TIME ZONE 'UTC')::date)::timestamp AT TIME ZONE 'UTC' AS month_start)
  SELECT (SELECT COALESCE(sum(CASE WHEN r.state = 'settled' THEN
             (SELECT COALESCE(sum(e.bytes),0) FROM chat.file_transfer_observations e
               WHERE e.reservation_id=r.id AND e.observed_at >= a.month_start)
             ELSE CASE WHEN a.kind='upload' THEN greatest(0,r.bytes-r.actual_bytes)
                ELSE greatest(r.bytes,r.actual_bytes) END END),0)
      FROM chat.file_transfer_reservations r
     WHERE r.kind = a.kind AND r.state <> 'cancelled'
       AND (a.kind = 'upload' AND r.state IN ('reserved','issued') AND (r.release_at IS NULL OR r.release_at>now())
            OR a.kind = 'download' AND (r.state = 'settled' OR r.created_at >= a.month_start))
       AND (a.scope = 'global' OR a.scope = 'account' AND r.account_id = a.id OR a.scope = 'group' AND r.chat_id = a.id))
   + CASE WHEN a.kind <> 'upload' THEN 0
          WHEN a.scope = 'global' THEN (SELECT COALESCE(sum(o.size_bytes),0) FROM chat.file_transfer_storage o WHERE o.state <> 'gone')
          ELSE (SELECT COALESCE(sum(o.size_bytes),0) FROM chat.file_transfer_storage o
                 WHERE o.state <> 'gone' AND (a.scope='account' AND o.owner_account=a.id OR EXISTS (SELECT 1 FROM chat.file_transfer_storage_refs ref
                     WHERE ref.storage_id = o.id AND (a.scope = 'account' AND ref.account_id = a.id OR a.scope = 'group' AND ref.chat_id = a.id))))
     END AS v FROM a`
const usage = async (kind: string, scope: string, id: string) =>
  Number(await value('SELECT chat.file_transfer_usage($1,$2,$3) AS v', [kind, scope, id]))
const predecessor = async (kind: string, scope: string, id: string) => Number(await value(PREDECESSOR, [kind, scope, id]))

async function configure() {
  const baseline = Number(await value("SELECT chat.file_transfer_usage('upload','global','*') AS v"))
  await db.query("INSERT INTO chat.file_transfer_limits(scope,scope_id,settings) VALUES('global','*',$1) ON CONFLICT(scope,scope_id) DO UPDATE SET settings=EXCLUDED.settings", [{
    inventory_ready: true, storage_global_bytes: baseline + 1e9, storage_account_bytes: 1e9, storage_group_bytes: 1e9,
    download_global_bytes: 1e9, download_account_bytes: 1e9, download_group_bytes: 1e9, upload_permit_seconds: 120,
    upload_edge_seconds: 400, upload_sign_seconds: 900, upload_inflight_seconds: 600,
    sign_window_seconds: 60, sign_account_count: 1000, sign_group_count: 1000, file_max_bytes: 1e6,
  }])
}
async function human(id: string) {
  await db.query("INSERT INTO auth.users(id,aud,role,email,raw_app_meta_data,raw_user_meta_data,created_at,updated_at) VALUES($1,'authenticated','authenticated',$2,'{\"provider\":\"email\"}','{}',now(),now())", [id, id + '@quota-reads.invalid'])
}
async function chat(id: string, owner: string) {
  await db.query("INSERT INTO chat.chats(id,kind,name,creator_user_id) VALUES($1,'group','quota reads',$2)", [id, owner])
  await db.query("INSERT INTO chat.chat_members(chat_id,user_id,role) VALUES($1,$2,'owner')", [id, owner])
}

beforeAll(async () => {
  if (!['127.0.0.1', 'localhost', '[::1]'].includes(new URL(url).hostname)) throw Error('Quota reader tests require an owned loopback database')
  db = new pg.Client({ connectionString: url }); await db.connect()
})
afterAll(async () => { await db?.end() })
beforeEach(async () => { await db.query('BEGIN') })
afterEach(async () => { await db.query('ROLLBACK') })

describe('file_transfer_usage answers what it answered before', () => {
  it('counts every hold and stored object as the single-statement predecessor did, for each kind and scope', async () => {
    const a = randomUUID(), b = randomUUID(), g = randomUUID(), h = randomUUID()
    for (const id of [a, b]) await human(id)
    await chat(g, a); await chat(h, a)
    await configure()
    const hold = async (kind: string, account: string, group: string, bytes: number, actual: number, state: string,
      release: string | null, created = 'now()') => {
      const id = randomUUID()
      await db.query(`INSERT INTO chat.file_transfer_reservations(id,kind,account_id,chat_id,subject,bytes,actual_bytes,state,created_at,expires_at)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,${created},now()+interval '1 minute')`, [id, kind, account, group, 'quota-reads/' + id, bytes, actual, state])
      // The insert trigger sets an upload's release time from its expiry; place it where the case needs it.
      if (kind === 'upload') await db.query(`UPDATE chat.file_transfer_reservations SET release_at=${release ?? 'NULL'} WHERE id=$1`, [id])
      return id
    }
    // Upload holds: open before release (counted), open without a release time (counted), released, settled, cancelled.
    await hold('upload', a, g, 100, 30, 'issued', "now()+interval '1 hour'")
    await hold('upload', a, g, 50, 0, 'reserved', null)
    await hold('upload', a, g, 40, 0, 'issued', "now()-interval '1 second'")
    await hold('upload', a, g, 20, 20, 'settled', "now()+interval '1 hour'")
    await hold('upload', a, g, 60, 0, 'cancelled', "now()+interval '1 hour'")
    await hold('upload', b, g, 10, 0, 'issued', "now()+interval '1 hour'")
    // Download holds: this month's open signature, an older one, a settled one with observations either side of the month, cancelled.
    await hold('download', a, g, 70, 90, 'issued', null)
    await hold('download', a, g, 70, 0, 'issued', null, "now()-interval '40 days'")
    const settled = await hold('download', a, h, 70, 0, 'settled', null, "now()-interval '40 days'")
    await db.query("INSERT INTO chat.file_transfer_observations(event_id,reservation_id,bytes,observed_at) VALUES($1,$3,40,now()-interval '40 days'),($2,$3,25,now())",
      [randomUUID(), randomUUID(), settled])
    await hold('download', b, g, 70, 0, 'cancelled', null)
    // Stored objects: owned only, owned by another and referenced, referenced twice by the same account, gone, another
    // account's reference in the group, deleting (still counted).
    const stored = async (owner: string | null, bytes: number, refs: [string, string][], state = 'ready') => {
      const id = randomUUID()
      await db.query("INSERT INTO chat.file_transfer_storage(id,owner_account,bucket_id,object_name,size_bytes) VALUES($1,$2,'oss',$3,$4)", [id, owner, randomUUID(), bytes])
      for (const [account, group] of refs) {
        await db.query('INSERT INTO chat.file_transfer_storage_refs(storage_id,chat_id,account_id) VALUES($1,$2,$3)', [id, group, account])
      }
      if (state !== 'ready') await db.query('UPDATE chat.file_transfer_storage SET state=$2 WHERE id=$1', [id, state])
    }
    await stored(a, 1000, [])
    await stored(b, 200, [[a, g]])
    await stored(null, 30, [[a, g], [a, h]])
    await stored(a, 7, [[a, g]], 'gone')
    await stored(null, 4000, [[b, g]])
    await stored(a, 5, [], 'deleting')

    // The fixture's own numbers, so the comparison below is not vacuous.
    expect(await usage('upload', 'account', a)).toBe(70 + 50 + 1000 + 200 + 30 + 5)
    expect(await usage('upload', 'group', g)).toBe(70 + 50 + 10 + 200 + 30 + 4000)
    expect(await usage('upload', 'group', h)).toBe(30)
    expect(await usage('download', 'account', a)).toBe(90 + 25)
    for (const kind of ['upload', 'download', 'unknown']) {
      for (const [scope, id] of [['global', '*'], ['account', a], ['account', b], ['group', g], ['group', h], ['unknown', a]]) {
        expect(await usage(kind, scope!, id!), `${kind} ${scope} ${id}`).toBe(await predecessor(kind, scope!, id!))
      }
    }
  })
})
