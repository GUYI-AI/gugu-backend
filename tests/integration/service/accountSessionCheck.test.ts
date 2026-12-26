import { randomUUID } from 'node:crypto'
import { createClient } from '@supabase/supabase-js'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

// One check for every account, through the real sign-in server and Data API: a request made with a sign-in that has
// ended, or by a banned account, is answered 401; the anonymous and service keys are not asked. The file service's
// question (chat.files_authorize) and its recheck notice follow the same facts.
const url = process.env.GUGU_INTEGRATION_SUPABASE_URL ?? ''
const anon = process.env.VITE_SUPABASE_ANON_KEY ?? ''
const service = process.env.GUGU_INTEGRATION_SERVICE_ROLE_KEY ?? ''
const databaseUrl = process.env.GUGU_INTEGRATION_DATABASE_URL ?? ''
const options = { auth: { autoRefreshToken: false, persistSession: false } }

let db: pg.Client
let listener: pg.Client
const notices: string[] = []
const made: string[] = []

async function account() {
  const email = `${randomUUID()}@account-check.invalid`, password = `Test-${randomUUID()}`
  const created = await createClient(url, service, options).auth.admin.createUser({ email, password, email_confirm: true })
  if (created.error) throw created.error
  made.push(created.data.user.id)
  const signIn = async () => {
    const signed = await createClient(url, anon, options).auth.signInWithPassword({ email, password })
    if (signed.error) throw signed.error
    return signed.data.session
  }
  return { id: created.data.user.id, signIn }
}
/** A Data API call as a released client makes it. */
async function call(token: string | null, key = anon) {
  const response = await fetch(`${url}/rest/v1/users?select=id&limit=1`, {
    headers: { apikey: key, authorization: `Bearer ${token ?? key}`, 'accept-profile': 'identity' },
  })
  const body = await response.json().catch(() => null) as { code?: string; message?: string } | unknown[] | null
  return { status: response.status, code: Array.isArray(body) ? undefined : body?.code }
}
const signOut = (token: string) => fetch(`${url}/auth/v1/logout?scope=local`, { method: 'POST', headers: { apikey: anon, authorization: `Bearer ${token}` } })
const ban = (id: string, value: string) => db.query(`UPDATE auth.users SET banned_until=${value} WHERE id=$1`, [id])
const sessionOf = (token: string) => (JSON.parse(Buffer.from(token.split('.')[1]!, 'base64url').toString()) as { session_id: string }).session_id
const valid = async (id: string, session: string | null) =>
  (await db.query('SELECT identity.account_session_is_valid($1,$2) AS v', [id, session])).rows[0].v as boolean
const settle = () => new Promise((resolve) => setTimeout(resolve, 300))

beforeAll(async () => {
  for (const value of [url, databaseUrl]) {
    if (!['127.0.0.1', 'localhost', '[::1]'].includes(new URL(value).hostname)) throw Error('Account checks require an isolated loopback installation')
  }
  db = new pg.Client({ connectionString: databaseUrl })
  listener = new pg.Client({ connectionString: databaseUrl })
  await db.connect()
  await listener.connect()
  listener.on('notification', (message) => { if (message.payload === 'account_access_changed') notices.push(message.channel) })
  await listener.query('LISTEN files_member_removed')
})
afterAll(async () => {
  for (const id of made) await createClient(url, service, options).auth.admin.deleteUser(id)
  await listener?.end()
  await db?.end()
})

describe('one account check for every request', () => {
  it('answers 401 for a sign-in that has ended and leaves the other one working', async () => {
    const who = await account()
    const [first, second] = [await who.signIn(), await who.signIn()]
    expect((await call(first.access_token)).status).toBe(200)
    expect((await signOut(first.access_token)).status).toBe(204)
    expect(await call(first.access_token)).toEqual({ status: 401, code: 'PGRST303' })
    expect((await call(second.access_token)).status).toBe(200)
  })

  it('answers 401 while the account is banned, on a sign-in that is still there', async () => {
    const who = await account()
    const session = await who.signIn()
    await ban(who.id, "now()+interval '1 day'")
    expect(await call(session.access_token)).toEqual({ status: 401, code: 'PGRST303' })
    const refused = await createClient(url, anon, options).auth.refreshSession({ refresh_token: session.refresh_token })
    expect(refused.error?.code).toBe('user_banned')
    await ban(who.id, 'NULL')
    expect((await call(session.access_token)).status).toBe(200)
  })

  it('does not ask the anonymous or the service key', async () => {
    // Without a subject the gate passes: whatever these answer is the table's own grant, never 401 from the gate.
    expect((await call(null)).code).not.toBe('PGRST303')
    expect((await call(null, service)).status).toBe(200)
  })

  it('accepts a token that names no sign-in, and refuses another account\'s, a malformed or an expired one', async () => {
    const [who, other] = [await account(), await account()]
    const session = sessionOf((await who.signIn()).access_token)
    expect(await valid(who.id, null)).toBe(true)
    expect(await valid(who.id, session)).toBe(true)
    expect(await valid(other.id, session)).toBe(false)
    expect(await valid(who.id, 'not-a-session')).toBe(false)
    expect(await valid(randomUUID(), null)).toBe(false)
    await db.query("UPDATE auth.sessions SET not_after=now()-interval '1 second' WHERE id=$1", [session])
    expect(await valid(who.id, session)).toBe(false)
  })

  it('stops a banned account and its agents from being live', async () => {
    const who = await account()
    const agent = randomUUID()
    await db.query("INSERT INTO identity.users(id,type,owner_user_id,display_name) VALUES($1,'agent',$2,'Checked agent')", [agent, who.id])
    const live = async () => (await db.query('SELECT identity.user_is_live($1) AS a, identity.user_is_live($2) AS b', [who.id, agent])).rows[0]
    expect(await live()).toEqual({ a: true, b: true })
    await ban(who.id, "now()+interval '1 day'")
    expect(await live()).toEqual({ a: false, b: false })
    await ban(who.id, "now()-interval '1 day'")
    expect(await live()).toEqual({ a: true, b: true })
    // A deleted account is refused like a banned one.
    await db.query('UPDATE auth.users SET deleted_at=now() WHERE id=$1', [who.id])
    expect(await live()).toEqual({ a: false, b: false })
    expect(await valid(who.id, null)).toBe(false)
    await db.query('UPDATE auth.users SET deleted_at=NULL WHERE id=$1', [who.id])
    expect(await live()).toEqual({ a: true, b: true })
    // An identity with no sign-in account has nothing to ban.
    const bare = randomUUID()
    await db.query("INSERT INTO identity.users(id,type,display_name) VALUES($1,'human','No sign-in')", [bare])
    expect((await db.query('SELECT identity.user_is_live($1) AS a', [bare])).rows[0].a).toBe(true)
  })

  it('decides the file service\'s question by the named sign-in, and without one by who is live', async () => {
    const who = await account()
    const session = sessionOf((await who.signIn()).access_token)
    const [agent, chat] = [randomUUID(), randomUUID()]
    await db.query("INSERT INTO identity.users(id,type,owner_user_id,display_name) VALUES($1,'agent',$2,'Reading agent')", [agent, who.id])
    await db.query('BEGIN')
    await db.query("INSERT INTO chat.chats(id,kind,name,creator_user_id) VALUES($1,'group','account check',$2)", [chat, who.id])
    await db.query("INSERT INTO chat.chat_members(chat_id,user_id,role) VALUES($1,$2,'owner'),($1,$3,'member')", [chat, who.id, agent])
    await db.query('COMMIT')
    const item = (await db.query(`INSERT INTO chat.workspace_items(chat_id,kind,filename,content_type,inline_text,size_bytes,created_by)
      VALUES($1,'document','a.txt','text/plain','a',1,$2) RETURNING id`, [chat, who.id])).rows[0].id as string
    const opens = async (user: string, sessionId: string | null) =>
      (await db.query('SELECT 1 FROM chat.files_authorize($1,$2,NULL,$3)', [item, user, sessionId])).rowCount === 1
    try {
      expect([await opens(who.id, session), await opens(who.id, null), await opens(agent, null)]).toEqual([true, true, true])
      await ban(who.id, "now()+interval '1 day'")
      expect([await opens(who.id, session), await opens(who.id, null), await opens(agent, null)]).toEqual([false, false, false])
      await ban(who.id, 'NULL')
      await db.query('DELETE FROM auth.sessions WHERE id=$1', [session])
      expect([await opens(who.id, session), await opens(who.id, null)]).toEqual([false, true])
    } finally {
      await db.query('DELETE FROM chat.chats WHERE id=$1', [chat])
      await db.query('DELETE FROM identity.users WHERE id=$1', [agent])
    }
  })

  it('tells the file service when access ends, and not when someone signs in or renews', async () => {
    const who = await account()
    await settle()
    notices.length = 0
    const session = await who.signIn()
    const renewed = await createClient(url, anon, options).auth.refreshSession({ refresh_token: session.refresh_token })
    expect(renewed.error).toBeNull()
    await settle()
    expect(notices).toHaveLength(0)
    await ban(who.id, "now()+interval '1 day'")
    await settle()
    expect(notices).toHaveLength(1)
    await ban(who.id, 'NULL')
    await settle()
    expect(notices).toHaveLength(2)
    await signOut(renewed.data.session!.access_token)
    await settle()
    expect(notices).toHaveLength(3)
  })
})
