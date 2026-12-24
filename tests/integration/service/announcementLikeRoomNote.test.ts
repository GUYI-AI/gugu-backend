import { randomUUID } from 'node:crypto'
import pg from 'pg'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'

/**
 * 20261213222000: liking and unliking an announcement no longer fail with 42703 in chat.note_room_change (the room
 * event a like sends is checked in chatChannels, which commits). Each test runs in a transaction that is rolled
 * back; this file runs in the serial group (the rollback replaces note_room_change).
 */
let db: pg.Client
beforeAll(async () => {
  const url = new URL(process.env.GUGU_INTEGRATION_DATABASE_URL ?? '')
  if (!['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) throw Error('announcementLikeRoomNote requires disposable loopback PostgreSQL')
  db = new pg.Client({ connectionString: url.href }); await db.connect()
})
beforeEach(async () => { await db.query('BEGIN'); await db.query("SET LOCAL statement_timeout='20s'") })
afterEach(async () => { await db.query('ROLLBACK') })
afterAll(async () => { await db?.end() })

/** Run `sql` as `user` through the client role; what it writes stays in the test's transaction. */
async function as(user: string, sql: string, values: unknown[] = []): Promise<void> {
  await db.query("SELECT set_config('request.jwt.claims',$1,true)", [JSON.stringify({ sub: user, role: 'authenticated' })])
  await db.query('SET LOCAL ROLE authenticated')
  try { await db.query(sql, values) } finally { await db.query('RESET ROLE') }
  await db.query('SET CONSTRAINTS ALL IMMEDIATE')
}
async function world() {
  const [owner, member] = [randomUUID(), randomUUID()]
  await db.query("INSERT INTO auth.users(id,email) SELECT id::uuid, id || '@like.invalid' FROM unnest($1::text[]) id", [[owner, member]])
  await db.query("INSERT INTO identity.users(id,type,display_name) SELECT id,'human','like' FROM unnest($1::text[]) id ON CONFLICT (id) DO NOTHING", [[owner, member]])
  const g = randomUUID(), notice = randomUUID()
  await db.query("INSERT INTO chat.chats(id,kind,name,creator_user_id) VALUES ($1,'group','like',$2)", [g, owner])
  await db.query("INSERT INTO chat.chat_members(chat_id,user_id,role) VALUES ($1,$2,'owner'),($1,$3,'member')", [g, owner, member])
  await db.query("INSERT INTO chat.group_announcements(id,chat_id,author_id,content) VALUES ($1,$2,$3,'notice')", [notice, g, owner])
  await db.query('SET CONSTRAINTS ALL IMMEDIATE')
  return { owner, member, g, notice }
}
const likes = async (notice: string) => Number((await db.query('SELECT count(*) AS n FROM chat.group_announcement_likes WHERE announcement_id=$1', [notice])).rows[0]!.n)

describe('liking an announcement', () => {
  it('a member likes and unlikes it', async () => {
    const w = await world()
    await as(w.member, 'INSERT INTO chat.group_announcement_likes(announcement_id,user_id) VALUES ($1,$2)', [w.notice, w.member])
    expect(await likes(w.notice)).toBe(1)
    await as(w.member, 'DELETE FROM chat.group_announcement_likes WHERE announcement_id=$1 AND user_id=$2', [w.notice, w.member])
    expect(await likes(w.notice)).toBe(0)
  })
})
