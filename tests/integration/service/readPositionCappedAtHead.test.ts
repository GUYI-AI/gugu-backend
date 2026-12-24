import { randomUUID } from 'node:crypto'
import pg from 'pg'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
const url = () => new URL(process.env.GUGU_INTEGRATION_DATABASE_URL ?? '').href
let db: pg.Client
beforeAll(async () => {
  if (!['localhost', '127.0.0.1', '[::1]'].includes(new URL(url()).hostname)) throw Error('readPositionCappedAtHead requires disposable loopback PostgreSQL')
  db = new pg.Client({ connectionString: url() }); await db.connect()
})
afterAll(async () => { await db?.end() })

/** A group of an owner and a member with three messages: head 3. */
async function group(c: pg.Client) {
  const [owner, member] = [randomUUID(), randomUUID()]
  await c.query("INSERT INTO auth.users(id,email) SELECT id::uuid, id || '@read-cap.invalid' FROM unnest($1::text[]) id", [[owner, member]])
  await c.query("INSERT INTO identity.users(id,type,display_name) SELECT id,'human','read cap' FROM unnest($1::text[]) id ON CONFLICT (id) DO NOTHING", [[owner, member]])
  const g = randomUUID()
  await c.query("INSERT INTO chat.chats(id,kind,name,creator_user_id) VALUES ($1,'group','read cap',$2)", [g, owner])
  await c.query("INSERT INTO chat.chat_members(chat_id,user_id,role) VALUES ($1,$2,'owner'),($1,$3,'member')", [g, owner, member])
  for (let i = 0; i < 3; i++) await post(c, g, owner)
  return { g, owner, member }
}
const post = (c: pg.Client, chat: string, sender: string, thread?: string) =>
  c.query("INSERT INTO chat.messages(id,chat_id,sender_user_id,content,thread_root_id) VALUES ($1,$2,$3,'m',$4) RETURNING id, seq", [randomUUID(), chat, sender, thread ?? null])
    .then(r => r.rows[0] as { id: string; seq: string })
/** Run sql as this user, as the API does. */
async function as<T>(c: pg.Client, user: string, sql: string, args: unknown[]): Promise<T[]> {
  await c.query('SAVEPOINT as_user')
  await c.query("SELECT set_config('request.jwt.claims',$1,true)", [JSON.stringify({ sub: user, role: 'authenticated' })])
  await c.query('SET LOCAL ROLE authenticated')
  try { const r = (await c.query(sql, args)).rows as T[]; await c.query('RESET ROLE'); await c.query('RELEASE SAVEPOINT as_user'); return r }
  catch (error) { await c.query('ROLLBACK TO SAVEPOINT as_user'); throw error }
}
const markRead = (c: pg.Client, user: string, chat: string, seq: number) =>
  as<{ last_read_seq: string }>(c, user, 'SELECT last_read_seq::text FROM chat.mark_read($1,$2)', [chat, seq]).then(r => r[0]!.last_read_seq)
const markStream = (c: pg.Client, user: string, chat: string, seq: number, root?: string) =>
  as<{ last_read_seq: string }>(c, user, 'SELECT last_read_seq::text FROM chat.mark_stream_read($1,$2,$3,$4)',
    [chat, root ? `thread:${chat}:${root}` : `main:${chat}`, seq, root ?? null]).then(r => r[0]!.last_read_seq)
const seat = async (chat: string, user: string) =>
  (await db.query('SELECT last_read_seq::text AS r, version FROM chat.chat_members WHERE chat_id=$1 AND user_id=$2', [chat, user])).rows[0] as { r: string; version: number }

describe('a read position stops at the last committed message', () => {
  beforeEach(async () => { await db.query('BEGIN') })
  afterEach(async () => { await db.query('ROLLBACK') })

  it('mark_read past the head stores the head and returns it; at or below the head it moves as before', async () => {
    const f = await group(db)
    expect(await markRead(db, f.member, f.g, 99)).toBe('3')
    expect((await seat(f.g, f.member)).r).toBe('3')
    expect(await markRead(db, f.member, f.g, 2)).toBe('3') // never back
    expect(await markRead(db, f.owner, f.g, 2)).toBe('2')
    expect(await markRead(db, f.owner, f.g, 3)).toBe('3')
    await post(db, f.g, f.owner)
    expect(await markRead(db, f.member, f.g, 99)).toBe('4')
  })

  it('mark_stream_read: the main stream and a thread stop at the same head', async () => {
    const f = await group(db)
    expect(await markStream(db, f.member, f.g, 120)).toBe('3')
    const root = await post(db, f.g, f.owner)
    await db.query('UPDATE chat.messages SET is_thread_root = true WHERE id=$1', [root.id])
    const reply = await post(db, f.g, f.owner, root.id)
    expect(reply.seq).toBe('5')
    expect(await markStream(db, f.member, f.g, 500, root.id)).toBe('5')
    expect(await markStream(db, f.member, f.g, 4, root.id)).toBe('5')
  })

  it('a thread row for a root that does not exist is still created (unchanged here), now at most the head', async () => {
    const f = await group(db)
    expect(await markStream(db, f.member, f.g, 500, 'no-such-root')).toBe('3')
    expect((await db.query('SELECT last_read_seq::text AS r FROM chat.chat_member_stream_read_state WHERE chat_id=$1 AND user_id=$2 AND stream_id=$3',
      [f.g, f.member, `thread:${f.g}:no-such-root`])).rows).toEqual([{ r: '3' }])
  })
})

describe('a read and a message being sent', () => {
  it('a read made while a message is uncommitted stores the head it saw; the next read moves past the message', async () => {
    const [a, b] = [new pg.Client({ connectionString: url() }), new pg.Client({ connectionString: url() })]
    await a.connect(); await b.connect()
    const f = await group(db)
    let reading: Promise<string> | undefined
    try {
      await a.query('BEGIN')
      const sending = await post(a, f.g, f.owner) // holds the chats row and the conversation's line lock until it commits
      expect(sending.seq).toBe('4')
      const [aPid, bPid] = [(await a.query('SELECT pg_backend_pid() AS p')).rows[0].p, (await b.query('SELECT pg_backend_pid() AS p')).rows[0].p]
      await b.query('BEGIN')
      reading = markRead(b, f.member, f.g, 4)
      // The read's own triggers wait on the line lock of the message being sent, as they did before this release
      // (chat.lock_lines); the position is already computed from the statement's snapshot, so it is the head then.
      let waiting = false
      for (let i = 0; i < 40 && !waiting; i++) {
        waiting = (await db.query(`SELECT 1 FROM pg_locks l WHERE l.pid = $1 AND NOT l.granted AND l.locktype = 'advisory'
          AND (l.classid::bigint << 32 | l.objid::bigint) = hashtextextended('chat:line:' || $3, 0) AND $2 = ANY(pg_blocking_pids($1))`, [bPid, aPid, f.g])).rows.length > 0
        if (!waiting) await new Promise(resolve => setTimeout(resolve, 25))
      }
      expect(waiting).toBe(true)
      await a.query('COMMIT')
      expect(await reading).toBe('3')
      await b.query('COMMIT')
      await b.query('BEGIN')
      expect(await markRead(b, f.member, f.g, 4)).toBe('4')
      await b.query('COMMIT')
    } finally {
      await a.query('ROLLBACK').catch(() => undefined)
      await reading?.catch(() => undefined)
      await b.query('ROLLBACK').catch(() => undefined)
      await db.query('DELETE FROM chat.chats WHERE id=$1', [f.g])
      await db.query('DELETE FROM auth.users WHERE id = ANY($1::uuid[])', [[f.owner, f.member]])
      await a.end(); await b.end()
    }
  })
})
