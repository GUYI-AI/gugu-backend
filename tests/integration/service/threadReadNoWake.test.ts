import { randomUUID } from 'node:crypto'
import pg from 'pg'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'

/**
 * 20261214031100: member_stream_read_changed (a thread read) is still written to the account log but no longer sends the
 * im_revision_advanced wake; every other event still wakes, group_collab_changed and chat_members_changed included (clients
 * released before GUYI-AI/gugu#5416 re-read on them). Each test runs in a transaction that is rolled back; this file runs
 * in the serial group (the rollback replaces publish_user_revision).
 */
let db: pg.Client
beforeAll(async () => {
  const url = new URL(process.env.GUGU_INTEGRATION_DATABASE_URL ?? '')
  if (!['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) throw Error('threadReadNoWake requires disposable loopback PostgreSQL')
  db = new pg.Client({ connectionString: url.href }); await db.connect()
})
beforeEach(async () => { await db.query('BEGIN'); await db.query("SET LOCAL statement_timeout='20s'") })
afterEach(async () => { await db.query('ROLLBACK') })
afterAll(async () => { await db?.end() })

async function world() {
  const [owner, peer] = [randomUUID(), randomUUID()]
  await db.query("INSERT INTO auth.users(id,email) SELECT id::uuid, id || '@thread-read.invalid' FROM unnest($1::text[]) id", [[owner, peer]])
  await db.query("INSERT INTO identity.users(id,type,display_name) SELECT id,'human','thread read' FROM unnest($1::text[]) id ON CONFLICT (id) DO NOTHING", [[owner, peer]])
  const g = randomUUID(), root = randomUUID()
  await db.query("INSERT INTO chat.chats(id,kind,name,creator_user_id) VALUES ($1,'group','thread read',$2)", [g, owner])
  await db.query("INSERT INTO chat.chat_members(chat_id,user_id,role) VALUES ($1,$2,'owner'),($1,$3,'member')", [g, owner, peer])
  await db.query("INSERT INTO chat.messages(id,chat_id,sender_user_id,content) VALUES ($1,$2,$3,'root')", [root, g, owner])
  await db.query('SET CONSTRAINTS ALL IMMEDIATE')
  return { owner, peer, g, root }
}
/** Each person's log head and the wakes so far: revisions are numbered per person. */
async function mark(users: string[]) {
  const heads = new Map((await db.query<{ user_id: string; head: string }>(
    'SELECT user_id, max(revision)::text AS head FROM chat.account_revisions WHERE user_id = ANY($1) GROUP BY user_id', [users])).rows.map(r => [r.user_id, Number(r.head)]))
  const wakes = Number((await db.query<{ n: string }>("SELECT count(*) AS n FROM realtime.messages WHERE event='im_revision_advanced' AND topic = ANY($1)", [users.map(u => `gugu:user:${u}:events`)])).rows[0]!.n)
  return { heads, wakes }
}
/** The log rows (event names, by person) and the wakes since a mark. */
const since = async (users: string[], at: Awaited<ReturnType<typeof mark>>) => {
  const rows = (await db.query<{ user_id: string; revision: string; event: string }>(
    'SELECT user_id, revision::text, event FROM chat.account_revisions WHERE user_id = ANY($1) ORDER BY user_id, revision', [users])).rows
  return { events: rows.filter(r => Number(r.revision) > (at.heads.get(r.user_id) ?? 0)).map(r => r.event), wakes: (await mark(users)).wakes - at.wakes }
}
async function as(user: string, sql: string, values: unknown[] = []) {
  await db.query("SELECT set_config('request.jwt.claims',$1,true)", [JSON.stringify({ sub: user, role: 'authenticated' })])
  await db.query('SET LOCAL ROLE authenticated')
  try { return (await db.query(sql, values)).rows } finally { await db.query('RESET ROLE') }
}

describe('a thread read is logged, not woken', () => {
  it('writes member_stream_read_changed to the reader and wakes no one', async () => {
    const w = await world(), at = await mark([w.peer])
    await as(w.peer, 'SELECT * FROM chat.mark_stream_read($1,$2,1,$3)', [w.g, `thread:${w.g}:${w.root}`, w.root])
    await db.query('SET CONSTRAINTS ALL IMMEDIATE')
    expect(await since([w.peer], at)).toEqual({ events: ['member_stream_read_changed'], wakes: 0 })
  })

  it('a work-board write and a seat change still wake every human member they write to', async () => {
    const w = await world()
    let at = await mark([w.owner, w.peer])
    await db.query("INSERT INTO chat.group_tasks(id,chat_id,title,status) VALUES ($1,$2,'t','todo')", [randomUUID(), w.g])
    await db.query('SET CONSTRAINTS ALL IMMEDIATE')
    expect(await since([w.owner, w.peer], at)).toEqual({ events: ['group_collab_changed', 'group_collab_changed'], wakes: 2 })
    at = await mark([w.owner, w.peer])
    await db.query("UPDATE chat.chat_members SET role='admin' WHERE chat_id=$1 AND user_id=$2", [w.g, w.peer])
    await db.query('SET CONSTRAINTS ALL IMMEDIATE')
    const seat = await since([w.owner, w.peer], at)
    expect([new Set(seat.events), seat.wakes]).toEqual([new Set(['chat_members_changed']), 2])
  })

  it('a thread read adds no wake to a transaction that wakes anyway', async () => {
    const w = await world()
    let at = await mark([w.peer])
    await db.query("UPDATE chat.chat_members SET role='admin' WHERE chat_id=$1 AND user_id=$2", [w.g, w.peer])
    await db.query('SET CONSTRAINTS ALL IMMEDIATE')
    const alone = await since([w.peer], at)
    expect(alone.wakes).toBeGreaterThan(0)
    at = await mark([w.peer])
    await db.query("UPDATE chat.chat_members SET role='member' WHERE chat_id=$1 AND user_id=$2", [w.g, w.peer])
    await as(w.peer, 'SELECT * FROM chat.mark_stream_read($1,$2,1,$3)', [w.g, `thread:${w.g}:${w.root}`, w.root])
    await db.query('SET CONSTRAINTS ALL IMMEDIATE')
    const both = await since([w.peer], at)
    expect(both.events).toEqual(expect.arrayContaining(['chat_members_changed', 'member_stream_read_changed']))
    expect(both.wakes).toBe(alone.wakes)
  })
})
