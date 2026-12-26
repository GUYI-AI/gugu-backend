// identity.handle_new_auth_user (20261226060000_sign_up_without_profile_email): an address belongs to whoever signs in
// with it now. The cases in a transaction roll back; the one through the sign-in service deletes its accounts.
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { rewindLaterReleases } from '../../support/opsRollback'

interface DatabaseClient {
  connect(): Promise<void>
  end(): Promise<void>
  query<Row = never>(sql: string, values?: unknown[]): Promise<{ rows: Row[] }>
}
const { Client } = createRequire(import.meta.url)('pg') as { Client: new (config: { connectionString: string }) => DatabaseClient }
const url = (process.env.GUGU_INTEGRATION_DATABASE_URL ?? '').trim()
const ROLLBACK = 'rollback-sign-up-without-profile-email.sql'
let database: DatabaseClient
let address: string

async function signUp(email: string | null, meta: Record<string, string> = {}): Promise<string> {
  const id = randomUUID()
  await database.query(`INSERT INTO auth.users (id,aud,role,email,email_confirmed_at,raw_app_meta_data,raw_user_meta_data,created_at,updated_at)
    VALUES ($1,'authenticated','authenticated',$2,now(),'{}',$3,now(),now())`, [id, email, JSON.stringify(meta)])
  return id
}
const signInWith = (id: string, email: string) => database.query('UPDATE auth.users SET email=$2 WHERE id=$1', [id, email])
const profile = async (id: string) => (await database.query<{ type: string; display_name: string; avatar: string | null; email: string | null }>(
  'SELECT type, display_name, avatar, email FROM identity.users WHERE id=$1', [id])).rows[0]

beforeAll(async () => {
  if (!['127.0.0.1', 'localhost', '[::1]'].includes(new URL(url).hostname)) throw new Error('signUpProfileEmail.test requires a disposable loopback database')
  database = new Client({ connectionString: url })
  await database.connect()
})
afterAll(async () => { await database?.end() })
beforeEach(() => { address = `first-${randomUUID().slice(0, 8)}@sign-up.invalid` })

describe('in a transaction', () => {
  beforeEach(async () => { await database.query('BEGIN') })
  afterEach(async () => { await database.query('ROLLBACK') })

  it('creates the profile without the address', async () => {
    expect(await profile(await signUp(address))).toEqual({ type: 'human', display_name: address.split('@')[0], avatar: null, email: null })
    expect(await profile(await signUp(null, { nickname: 'Ann' }))).toMatchObject({ display_name: 'Ann', email: null })
  })

  it('lets an address its owner gave up be used, also when an older profile still carries it', async () => {
    const before = await signUp(address)
    await database.query('UPDATE identity.users SET email=$2 WHERE id=$1', [before, address])
    await signInWith(before, `next-${address}`)
    const after = await signUp(address)
    expect(await profile(after)).toMatchObject({ type: 'human', email: null })
    // What was stored before stays.
    expect(await profile(before)).toMatchObject({ email: address })
  })

  it('still refuses an address somebody signs in with', async () => {
    await signUp(address)
    await expect(signUp(address)).rejects.toMatchObject({ code: '23505', constraint: 'users_email_partial_key' })
  })

  it('keeps the name, picture and stored address of a profile that is already there', async () => {
    const id = randomUUID()
    await database.query("INSERT INTO identity.users (id,type,display_name,email) VALUES ($1,'human','Before',$2)", [id, address])
    await database.query(`INSERT INTO auth.users (id,aud,role,email,raw_app_meta_data,raw_user_meta_data) VALUES ($1,'authenticated','authenticated',$2,'{}','{"nickname":"After"}')`, [id, address])
    expect(await profile(id)).toMatchObject({ display_name: 'Before', email: address })
  })

  it('rolls back to copying the address and refusing one another profile carries', async () => {
    await rewindLaterReleases(database, { through: ROLLBACK })
    const before = await signUp(address)
    expect(await profile(before)).toMatchObject({ email: address })
    await signInWith(before, `next-${address}`)
    await expect(signUp(address)).rejects.toMatchObject({ code: '23505' })
  })

  it('is not callable by API roles before or after the rollback', async () => {
    const open = async () => (await database.query<{ r: string }>(`SELECT r FROM unnest(ARRAY['public','anon','authenticated','service_role']) r
      WHERE has_function_privilege(r, 'identity.handle_new_auth_user()', 'EXECUTE')`)).rows
    expect(await open()).toEqual([])
    await rewindLaterReleases(database, { through: ROLLBACK })
    expect(await open()).toEqual([])
  })

  describe('filling the profile addresses in, for a search from before', () => {
    const script = (name: string) => readFileSync(new URL(`../../../ops/${name}`, import.meta.url), 'utf8').replace(/^(BEGIN|COMMIT);$/gm, '')
    const fill = () => database.query(script('fill-profile-email-from-sign-in.sql'))
    const undo = () => rewindLaterReleases(database, { through: 'rollback-fill-profile-email-from-sign-in.sql' })
    const stored = (...ids: string[]) => Promise.all(ids.map(async id => (await profile(id))!.email))
    // One person moved on from the address, a second one signed up with it, a third has only a phone number now.
    let moved: string, second: string, phoneOnly: string
    beforeEach(async () => {
      moved = await signUp(address)
      await database.query('UPDATE identity.users SET email=$2 WHERE id=$1', [moved, address])
      await signInWith(moved, `next-${address}`)
      second = await signUp(address)
      phoneOnly = await signUp(null)
      await database.query('UPDATE identity.users SET email=$2 WHERE id=$1', [phoneOnly, `gone-${address}`])
    })

    it('gives everyone the address they sign in with, and undoes it', async () => {
      await rewindLaterReleases(database, { through: ROLLBACK })
      const untouched = await signUp(`same-${address}`)
      await fill()
      expect(await stored(moved, second, phoneOnly)).toEqual([`next-${address}`, address, null])
      expect((await database.query('SELECT 1 FROM chat_private.profile_email_fill_backup WHERE user_id=$1', [untouched])).rows).toEqual([])
      expect((await database.query(`SELECT r FROM unnest(ARRAY['public','anon','authenticated','service_role','gugu_files']) r
        WHERE has_table_privilege(r, 'chat_private.profile_email_fill_backup', 'SELECT,INSERT,UPDATE,DELETE')`)).rows).toEqual([])
      await undo()
      expect(await stored(moved, second, phoneOnly, untouched)).toEqual([address, null, `gone-${address}`, `same-${address}`])
      expect((await database.query("SELECT to_regclass('chat_private.profile_email_fill_backup') AS t")).rows).toEqual([{ t: null }])
    })

    it('refuses the undo as a whole when somebody signed up with an old address since', async () => {
      await rewindLaterReleases(database, { through: ROLLBACK })
      await fill()
      await signUp(`gone-${address}`)
      await database.query('SAVEPOINT s')
      await expect(undo()).rejects.toMatchObject({ code: '23505' })
      await database.query('ROLLBACK TO s')
      expect(await stored(moved, second, phoneOnly)).toEqual([`next-${address}`, address, null])
    })

    it('refuses before the rollback, and a second time', async () => {
      await database.query('SAVEPOINT s')
      await expect(fill()).rejects.toThrow('run ops/rollback-sign-up-without-profile-email.sql first')
      await database.query('ROLLBACK TO s')
      await rewindLaterReleases(database, { through: ROLLBACK })
      await fill()
      await expect(fill()).rejects.toMatchObject({ code: '42P07' })
    })
  })
})

it('through the sign-in service: a given-up address signs up, one in use is refused as taken, a phone number is not affected', async () => {
  const api = process.env.GUGU_INTEGRATION_SUPABASE_URL!, key = process.env.GUGU_INTEGRATION_SERVICE_ROLE_KEY!
  const call = async (method: string, path: string, body?: unknown) => {
    const response = await fetch(`${api}/auth/v1/${path}`, {
      method, headers: { apikey: key, authorization: `Bearer ${key}`, 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined })
    return { status: response.status, body: await response.json().catch(() => null) as { id?: string; user?: { id: string }; error_code?: string } | null }
  }
  const password = randomUUID(), made: string[] = []
  const add = (answer: Awaited<ReturnType<typeof call>>) => { const id = answer.body?.user?.id ?? answer.body?.id; if (answer.status === 200 && id) made.push(id); return answer }
  try {
    const before = add(await call('POST', 'signup', { email: address, password }))
    expect(before.status).toBe(200)
    await database.query('UPDATE identity.users SET email=$2 WHERE id=$1', [made[0], address])
    expect((await call('PUT', `admin/users/${made[0]}`, { email: `next-${address}`, email_confirm: true })).status).toBe(200)

    expect(add(await call('POST', 'signup', { email: address, password })).status).toBe(200)
    expect(await call('POST', 'signup', { email: `next-${address}`, password })).toMatchObject({ status: 422, body: { error_code: 'user_already_exists' } })
    const phone = `1555${String(Date.now()).slice(-7)}`
    expect(add(await call('POST', 'admin/users', { phone, password, phone_confirm: true })).status).toBe(200)
    expect(await profile(made[2]!)).toMatchObject({ type: 'human', email: null })
  } finally {
    for (const id of made) await call('DELETE', `admin/users/${id}`)
  }
  expect(made).toHaveLength(3)
})
