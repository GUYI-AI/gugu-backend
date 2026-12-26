// 20261226177800_unread_counts: the number of unread messages behind a conversation's row. It counts what my_list's
// first_unread starts from, for my own seats only. Every case rolls back.
import { randomUUID } from 'node:crypto'
import pg from 'pg'
import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from 'vitest'
import { rewindLaterReleases } from '../../support/opsRollback'
import { releases } from '../../../scripts/foundation.mjs'

const RELEASE = '20261226177800_unread_counts'
let db: pg.Client
beforeAll(async () => {
  const url = new URL(process.env.GUGU_INTEGRATION_DATABASE_URL ?? '')
  if (!['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) throw Error('unreadCounts requires disposable loopback PostgreSQL')
  db = new pg.Client({ connectionString: url.href }); await db.connect()
})
afterAll(async () => { await db?.end() })
beforeEach(async () => { await db.query('BEGIN'); await db.query("SET LOCAL statement_timeout='60s'") })
afterEach(async () => { await db.query('ROLLBACK') })

async function people(n: number): Promise<string[]> {
  const ids = Array.from({ length: n }, () => randomUUID())
  await db.query("INSERT INTO auth.users(id,email) SELECT id::uuid, id || '@unread.invalid' FROM unnest($1::text[]) id", [ids])
  await db.query("INSERT INTO identity.users(id,type,display_name) SELECT id,'human','unread ' || left(id,4) FROM unnest($1::text[]) id ON CONFLICT (id) DO NOTHING", [ids])
  return ids
}
async function group(members: string[]): Promise<string> {
  const id = randomUUID()
  await db.query("INSERT INTO chat.chats(id,kind,name,creator_user_id) VALUES ($1,'group','unread group',$2)", [id, members[0]])
  await db.query("INSERT INTO chat.chat_members(chat_id,user_id,role,listen_mode,inbox_published_at) SELECT $1,u,CASE WHEN u=$2 THEN 'owner' ELSE 'member' END,'passive',now() FROM unnest($3::text[]) u", [id, members[0], members])
  return id
}
type Send = { to?: string[]; whisper?: boolean; content_type?: string; client?: string; thread?: string; together?: string }
async function send(chat: string, sender: string | null, opts: Send = {}): Promise<string> {
  const id = randomUUID()
  await db.query(`INSERT INTO chat.messages(id,chat_id,sender_user_id,content,content_type,to_user_ids,is_whisper,client_message_id,
      thread_root_id,send_group_id,send_group_size) VALUES ($1,$2,$3,'unread',$4,$5,$6,$7,$8,$9,$10)`,
  [id, chat, sender, opts.content_type ?? 'text', opts.to ?? null, opts.whisper ?? false,
    opts.client?.replace('<id>', id) ?? id, opts.thread ?? null, opts.together ?? null, opts.together ? 2 : null])
  return id
}
async function as<T>(user: string, sql: string, args: unknown[] = []): Promise<T[]> {
  await db.query("SELECT set_config('request.jwt.claims',$1,true)", [JSON.stringify({ sub: user, role: 'authenticated' })])
  await db.query('SET LOCAL ROLE authenticated')
  const rows = (await db.query(sql, args)).rows as T[]
  await db.query('RESET ROLE')
  return rows
}
async function counts(user: string, chats: string[]): Promise<Record<string, number>> {
  const rows = await as<{ chat_id: string; unread: number }>(user, 'SELECT * FROM chat.unread_counts($1)', [chats])
  return Object.fromEntries(rows.map(r => [r.chat_id, r.unread]))
}
/** The statement fails with this code; the transaction goes on. */
async function refused(work: () => Promise<unknown>, code: string) {
  await db.query('SAVEPOINT refused')
  await expect(work()).rejects.toMatchObject({ code })
  await db.query('ROLLBACK TO SAVEPOINT refused')
}
const read = (chat: string, user: string, message: string) => db.query(
  'UPDATE chat.chat_members SET last_read_seq=(SELECT seq FROM chat.messages WHERE id=$3) WHERE chat_id=$1 AND user_id=$2', [chat, user, message])
async function listRow(user: string, chat: string) {
  const [row] = await as<{ v: { rows: Record<string, unknown>[] } }>(user, 'SELECT chat.my_list(ARRAY[$1]) v', [chat])
  return row!.v.rows[0]!
}

it('counts what arrived in the main line after my read position and that I can see', async () => {
  const [me, b, c] = await people(3)
  const g = await group([me!, b!, c!])
  const seen = await send(g, b!)
  await read(g, me!, seen)
  expect(await counts(me!, [g])).toEqual({ [g]: 0 })

  const first = await send(g, b!)
  const album = randomUUID()
  await send(g, b!, { together: album })
  await send(g, b!, { together: album })                                  // two files sent together: one
  await send(g, c!, { to: [me!] })                                        // a call is unread too
  await send(g, b!, { whisper: true, to: [me!] })                         // a whisper to me
  await send(g, me!)                                                      // mine
  await send(g, b!, { whisper: true, to: [c!] })                          // a whisper between two others
  await send(g, null, { content_type: 'system' })                         // a system notice
  await send(g, b!, { content_type: 'system', client: 'turn-failure:<id>:notAdmitted' }) // a held-delivery notice
  await send(g, b!, { thread: first })                                    // a reply in a thread
  const hidden = await send(g, b!)
  await db.query('UPDATE chat.messages SET deleted_for_user_ids=jsonb_build_array($1::text) WHERE id=$2', [me, hidden])
  const gone = await send(g, b!)
  await db.query('UPDATE chat.messages SET deleted_at=now() WHERE id=$1', [gone])

  expect(await counts(me!, [g])).toEqual({ [g]: 4 })
  // The list's first unread is the first of the counted ones.
  expect((await listRow(me!, g)).first_unread).toMatchObject({ message_id: first })
})

// The list looks for a first unread only after another's public message or a call; the number goes by the same rule.
it('has no number for a whisper I only see as its agent\'s owner, until the list has an unread too', async () => {
  const [me, b, agent] = await people(3)
  await db.query("UPDATE identity.users SET type='agent', owner_user_id=$1 WHERE id=$2", [me, agent])
  const g = await group([me!, b!, agent!])
  const seen = await send(g, b!)
  await read(g, me!, seen)
  const whisper = await send(g, agent!, { whisper: true, to: [b!] })
  expect((await listRow(me!, g)).first_unread).toBeFalsy()
  expect(await counts(me!, [g])).toEqual({ [g]: 0 })
  // Both then start at the whisper.
  await send(g, b!)
  expect((await listRow(me!, g)).first_unread).toMatchObject({ message_id: whisper })
  expect(await counts(me!, [g])).toEqual({ [g]: 2 })
})

it('counts a whisper to me that is the only new message', async () => {
  const [me, b] = await people(2)
  const g = await group([me!, b!])
  const whisper = await send(g, b!, { whisper: true, to: [me!] })
  expect((await listRow(me!, g)).first_unread).toMatchObject({ message_id: whisper })
  expect(await counts(me!, [g])).toEqual({ [g]: 1 })
})

it('stops at 1000 sends, files sent together counting as one', async () => {
  const [me, b] = await people(2)
  const g = await group([me!, b!])
  // n sends of two files each.
  const pairs = async (n: number) => {
    for (let i = 0; i < n; i++) {
      const together = randomUUID()
      await send(g, b!, { together })
      await send(g, b!, { together })
    }
  }
  await pairs(600)
  expect(await counts(me!, [g])).toEqual({ [g]: 600 })                    // 1200 rows
  for (let i = 0; i < 399; i++) await send(g, b!)
  expect(await counts(me!, [g])).toEqual({ [g]: 999 })
  await pairs(3)
  expect(await counts(me!, [g])).toEqual({ [g]: 1000 })
}, 120_000)

it('answers for my own seats only', async () => {
  const [me, b, outsider] = await people(3)
  const g = await group([b!, me!])
  const theirs = await group([b!])
  await send(g, b!)
  await send(theirs, b!)
  expect(await counts(me!, [g, theirs, randomUUID()])).toEqual({ [g]: 1 })
  expect(await counts(outsider!, [g, theirs])).toEqual({})

  await db.query('DELETE FROM chat.chat_members WHERE chat_id=$1 AND user_id=$2', [g, me])
  expect(await counts(me!, [g])).toEqual({})
})

it('refuses a caller who is not signed in or not live, and a call without a short list of ids', async () => {
  const [me] = await people(1)
  await refused(() => counts(me!, Array.from({ length: 201 }, () => randomUUID())), '22023')
  await refused(() => as(me!, 'SELECT * FROM chat.unread_counts(NULL)'), '22023')
  await refused(async () => { await db.query('SET LOCAL ROLE anon'); await db.query("SELECT * FROM chat.unread_counts(ARRAY['x'])") }, '42501')
  // The shared rule takes any viewer, so no client may call it.
  await refused(() => as(me!, "SELECT * FROM chat_private.unread_messages('x', 'y', 0, NULL, 1)"), '42501')
  await db.query('UPDATE identity.users SET removed_at=now() WHERE id=$1', [me])
  await refused(() => counts(me!, []), '42501')
})

it('inlines the shared rule into the reads that use it', async () => {
  const { rows } = await db.query(`EXPLAIN (VERBOSE, COSTS OFF)
    SELECT m.id FROM chat_private.unread_messages('x', 'y', 0, NULL, 1) m ORDER BY m.seq LIMIT 1`)
  // A call left in the plan is a function that was not inlined.
  expect(rows.map(r => r['QUERY PLAN']).join('\n')).not.toMatch(/unread_messages/)
})

it('rolls back to the list as it was, and installs again', async () => {
  const [me, b] = await people(2)
  const g = await group([me!, b!])
  const first = await send(g, b!)
  await rewindLaterReleases(db, { through: 'rollback-unread-counts.sql' })
  expect((await listRow(me!, g)).first_unread).toMatchObject({ message_id: first })
  await refused(() => counts(me!, [g]), '42883')

  await db.query(releases.find(entry => entry.version === RELEASE)!.sql)
  expect((await listRow(me!, g)).first_unread).toMatchObject({ message_id: first })
  expect(await counts(me!, [g])).toEqual({ [g]: 1 })
})
