import { randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { BEGIN_READING_REVISIONS } from '../../support/revisionTransaction'

// Accepting a friend request leaves the accepter's first line in the new DM, after the requester's note when there is
// one; retries add nothing. Runs as the authenticated accepter against the migrated loopback database; every case rolls
// back.
interface DatabaseClient {
  connect(): Promise<void>
  end(): Promise<void>
  query<Row = never>(sql: string, values?: unknown[]): Promise<{ rows: Row[] }>
}
const { Client } = createRequire(import.meta.url)('pg') as {
  Client: new (config: { connectionString: string }) => DatabaseClient
}
let database: DatabaseClient
let requester: string
let accepter: string
const ZH = '我通过了你的好友申请，现在我们可以开始聊天了'
const EN = 'I accepted your friend request. Now we can start chatting.'

async function asUser(id: string) {
  await database.query('SET LOCAL role TO authenticated')
  await database.query("SELECT set_config('request.jwt.claims', $1, true)", [JSON.stringify({ sub: id, role: 'authenticated' })])
}
async function asService() { await database.query('RESET role') }
async function request(message: string | null) {
  await asService()
  const id = randomUUID()
  await database.query('INSERT INTO identity.friend_requests (id,sender_id,receiver_id,message) VALUES ($1,$2,$3,$4)', [id, requester, accepter, message])
  return id
}
async function accept(id: string, locale?: string) {
  await asUser(accepter)
  const sql = locale === undefined ? 'SELECT * FROM identity.accept_friend_request_by_id($1)' : 'SELECT * FROM identity.accept_friend_request_by_id($1,$2)'
  return (await database.query<{ chat_id: string }>(sql, locale === undefined ? [id] : [id, locale])).rows[0]!.chat_id
}
async function dmMessages(chatId: string) {
  await asUser(requester)
  return (await database.query<{ id: string; sender_user_id: string; content: string }>(
    'SELECT id, sender_user_id, content FROM chat.messages_view WHERE chat_id = $1 ORDER BY seq', [chatId])).rows
}

beforeAll(async () => {
  const url = new URL(process.env.GUGU_INTEGRATION_DATABASE_URL ?? '')
  if (!['postgres:', 'postgresql:'].includes(url.protocol) || !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) {
    throw new Error('Friend acceptance tests require a loopback PostgreSQL database')
  }
  database = new Client({ connectionString: url.href })
  await database.connect()
})
afterAll(async () => { await database?.end() })
beforeEach(async () => {
  await database.query(BEGIN_READING_REVISIONS)
  requester = randomUUID(); accepter = randomUUID()
  for (const id of [requester, accepter]) {
    await database.query(`INSERT INTO auth.users (id,aud,role,email,raw_app_meta_data,raw_user_meta_data,created_at,updated_at)
      VALUES ($1,'authenticated','authenticated',$2,'{"provider":"email","providers":["email"]}','{}',now(),now())`,
    [id, `${id}@friend-accept-fixture.invalid`])
  }
  await database.query(`INSERT INTO identity.users (id, type, display_name) VALUES ($1,'human','Requester'),($2,'human','Accepter')
    ON CONFLICT (id) DO UPDATE SET display_name = EXCLUDED.display_name`, [requester, accepter])
})
afterEach(async () => {
  if (!database) return
  try {
    await database.query('SET CONSTRAINTS ALL IMMEDIATE')
  } finally {
    await database.query('ROLLBACK')
  }
})

describe('friend acceptance first message', () => {
  it('without a note, the DM holds only the accepter\'s line, once across retries', async () => {
    const id = await request(null)
    const chat = await accept(id)
    expect(await accept(id)).toBe(chat)
    expect(await dmMessages(chat)).toEqual([{ id: 'friend-accept:' + id, sender_user_id: accepter, content: ZH }])
  })

  it('with a note, the requester\'s note comes first and the accepter\'s line after it', async () => {
    const id = await request('  Hi, it is the requester  ')
    const chat = await accept(id)
    await accept(id)
    expect(await dmMessages(chat)).toEqual([
      { id: 'friend-request:' + id, sender_user_id: requester, content: 'Hi, it is the requester' },
      { id: 'friend-accept:' + id, sender_user_id: accepter, content: ZH },
    ])
  })

  it('writes the line in the accepter\'s UI language: en-US English, anything else Chinese', async () => {
    const english = await accept(await request(null), 'en-US')
    expect((await dmMessages(english)).map((row) => row.content)).toEqual([EN])
  })

  it('stays closed to anonymous callers', async () => {
    await asService()
    const { rows } = await database.query<{ anon: boolean; authenticated: boolean }>(`SELECT
      has_function_privilege('anon', 'identity.accept_friend_request_by_id(text,text)', 'EXECUTE') AS anon,
      has_function_privilege('authenticated', 'identity.accept_friend_request_by_id(text,text)', 'EXECUTE') AS authenticated`)
    expect(rows).toEqual([{ anon: false, authenticated: true }])
  })
})
