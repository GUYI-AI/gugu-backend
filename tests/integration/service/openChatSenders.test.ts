import { randomUUID } from 'node:crypto'
import pg from 'pg'
import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from 'vitest'

/** chat.open_chat answers people[]: the lean identity of each sender of the rows it returns, once (20261212200505). */
let db: pg.Client
beforeAll(async () => {
  const url = new URL(process.env.GUGU_INTEGRATION_DATABASE_URL ?? '')
  if (!['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)) throw new Error('openChatSenders requires disposable loopback PostgreSQL')
  db = new pg.Client({ connectionString: url.href })
  await db.connect()
})
beforeEach(async () => { await db.query('BEGIN'); await db.query("SET LOCAL statement_timeout='20s'") })
afterEach(async () => { await db.query('ROLLBACK') })
afterAll(async () => { await db?.end() })

async function person(): Promise<string> {
  const id = randomUUID()
  await db.query("INSERT INTO auth.users(id,email) VALUES ($1::uuid, $1 || '@senders.invalid')", [id])
  await db.query("INSERT INTO identity.users(id,type,display_name) VALUES ($1,'human','sender ' || left($1,4)) ON CONFLICT (id) DO NOTHING", [id])
  return id
}
async function send(chat: string, sender: string, opts: { to?: string[]; reply?: string } = {}): Promise<string> {
  const id = randomUUID()
  await db.query("INSERT INTO chat.messages(id,chat_id,sender_user_id,content,content_type,to_user_ids,reply_to_message_id) VALUES ($1,$2,$3,'hello','text',$4,$5)",
    [id, chat, sender, opts.to ?? null, opts.reply ?? null])
  return id
}
async function open(user: string, chat: string, tail = 0): Promise<Record<string, unknown>> {
  await db.query("SELECT set_config('request.jwt.claims',$1,true)", [JSON.stringify({ sub: user, role: 'authenticated' })])
  await db.query('SET LOCAL ROLE authenticated')
  const v = (await db.query("SELECT chat.open_chat($1,$2,'[]') v", [chat, tail])).rows[0].v
  await db.query('RESET ROLE')
  return v
}

it('answers everyone the returned rows draw once: senders, replied-to authors, addressees', async () => {
  const [me, b, c, silent] = [await person(), await person(), await person(), await person()]
  const [quoted, addressed] = [await person(), await person()]
  const g = randomUUID()
  await db.query("INSERT INTO chat.chats(id,kind,name,creator_user_id) VALUES ($1,'group','senders',$2)", [g, me])
  await db.query("INSERT INTO chat.chat_members(chat_id,user_id,role,listen_mode) SELECT $1,u,'member','passive' FROM unnest($2::text[]) u", [g, [me, b, c, silent, quoted, addressed]])
  const old = await send(g, quoted)
  // keep the quoted message out of the window: 30 newer ones from b and c, then a reply to it and a message to someone
  for (let i = 0; i < 28; i++) await send(g, i % 2 ? b : c)
  await send(g, b, { reply: old })
  await send(g, me, { to: [addressed, '*'] })
  const answer = await open(me, g)
  const latest = answer.latest as Array<{ sender_user_id: string }>
  expect(latest).toHaveLength(30)
  expect(latest.map(m => m.sender_user_id)).not.toContain(quoted)
  const people = answer.people as Array<Record<string, unknown>>
  expect(people.map(p => p.id)).toEqual([me, b, c, quoted, addressed].sort())
  const users = (await db.query('SELECT id,display_name,type,created_at FROM identity.users WHERE id=ANY($1)', [[me, b, c]])).rows
  for (const u of users) expect(people.find(p => p.id === u.id)).toMatchObject({ display_name: u.display_name, type: u.type })
  // The rest of the answer is what it was.
  expect(Object.keys(answer).sort()).toEqual(['changed', 'ev', 'latest', 'latest_seq', 'people', 'reads', 'room', 'view_v'])
  // A tail already up to date returns no rows, so no people.
  const upToDate = await open(me, g, Number(answer.latest_seq))
  expect(upToDate.latest).toBeNull()
  expect(upToDate.people).toEqual([])
})
