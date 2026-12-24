import { randomUUID } from 'node:crypto'
import pg from 'pg'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
const url = () => new URL(process.env.GUGU_INTEGRATION_DATABASE_URL ?? '').href
let db: pg.Client
beforeAll(async () => {
  if (!['localhost', '127.0.0.1', '[::1]'].includes(new URL(url()).hostname)) throw Error('joinedSeqZeroBeforeTracking requires disposable loopback PostgreSQL')
  db = new pg.Client({ connectionString: url() }); await db.connect()
})
afterAll(async () => { await db?.end() })

async function people(c: pg.Client, n: number): Promise<string[]> {
  const ids = Array.from({ length: n }, () => randomUUID())
  await c.query("INSERT INTO auth.users(id,email) SELECT id::uuid, id || '@joined-zero.invalid' FROM unnest($1::text[]) id", [ids])
  await c.query("INSERT INTO identity.users(id,type,display_name) SELECT id,'human','joined zero' FROM unnest($1::text[]) id ON CONFLICT (id) DO NOTHING", [ids])
  return ids
}
async function group(c: pg.Client, owner: string, members: string[]): Promise<string> {
  const g = randomUUID()
  await c.query("INSERT INTO chat.chats(id,kind,name,creator_user_id) VALUES ($1,'group','joined zero',$2)", [g, owner])
  await c.query("INSERT INTO chat.chat_members(chat_id,user_id,role) SELECT $1,u,CASE WHEN u=$2 THEN 'owner' ELSE 'member' END FROM unnest($3::text[]) u", [g, owner, [owner, ...members]])
  return g
}
const post = (c: pg.Client, chat: string, sender: string) =>
  c.query("INSERT INTO chat.messages(id,chat_id,sender_user_id,content) VALUES ($1,$2,$3,'m')", [randomUUID(), chat, sender])
const joined = async (c: pg.Client, chat: string, user: string) =>
  (await c.query<{ j: string | null }>('SELECT joined_seq::text AS j FROM chat.chat_members WHERE chat_id=$1 AND user_id=$2', [chat, user])).rows[0]!.j

describe('join points from before recording are 0', () => {
  beforeEach(async () => { await db.query('BEGIN'); await db.query("SET LOCAL statement_timeout='60s'") })
  afterEach(async () => { await db.query('ROLLBACK') })

  it('a member who leaves and joins a conversation with messages again gets a join point of 1 or more', async () => {
    const [owner, member] = await people(db, 2)
    const g = await group(db, owner!, [member!])
    expect(await joined(db, g, member!)).toBe('0')
    await post(db, g, owner!)
    await db.query('DELETE FROM chat.chat_members WHERE chat_id=$1 AND user_id=$2', [g, member])
    await db.query("INSERT INTO chat.chat_members(chat_id,user_id,role) VALUES ($1,$2,'member')", [g, member])
    expect(Number(await joined(db, g, member!))).toBeGreaterThanOrEqual(1)
  })

  it('no null gets in: an insert naming null gets its join point, an update to null is refused', async () => {
    const [owner, member] = await people(db, 2)
    const g = await group(db, owner!, [])
    await post(db, g, owner!)
    await db.query("INSERT INTO chat.chat_members(chat_id,user_id,role,joined_seq) VALUES ($1,$2,'member',NULL)", [g, member])
    expect(await joined(db, g, member!)).toBe('1')
    await db.query('SAVEPOINT refused')
    await expect(db.query('UPDATE chat.chat_members SET joined_seq = NULL WHERE chat_id=$1 AND user_id=$2', [g, member])).rejects.toMatchObject({ code: '23502' })
    await db.query('ROLLBACK TO SAVEPOINT refused')
  })
})
