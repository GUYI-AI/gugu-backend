// hooks.accounts_by_email (20261225145000_accounts_by_email): the accounts an extension says a full address belongs to,
// besides the one that signs in with it. Authenticated role and real JWT claims; every case rolls back.
import { randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { BEGIN_READING_REVISIONS } from '../../support/revisionTransaction'
import { rewindLaterReleases } from '../../support/opsRollback'

interface DatabaseClient {
  connect(): Promise<void>
  end(): Promise<void>
  query<Row = never>(sql: string, values?: unknown[]): Promise<{ rows: Row[] }>
}
const { Client } = createRequire(import.meta.url)('pg') as { Client: new (config: { connectionString: string }) => DatabaseClient }
const url = (process.env.GUGU_INTEGRATION_DATABASE_URL ?? '').trim()

let database: DatabaseClient
let ids: Awaited<ReturnType<typeof seed>>

/**
 * ann searches. `own` signs in with the address; `seat` signs in with another one and an extension says the address is
 * theirs too. The rest are accounts an answer must not bring through: removed, closed (an extension says it is not live),
 * somebody else's agent, ann.
 */
async function seed() {
  const [ann, own, seat, removed, closed, agent] = Array.from({ length: 6 }, () => randomUUID())
  const tag = randomUUID().slice(0, 8)
  const address = `work-${tag}@accounts-by-email.invalid`
  for (const [name, id] of [['ann', ann], ['own', own], ['seat', seat], ['removed', removed], ['closed', closed]] as const) {
    const email = name === 'own' ? address : `${name}-${tag}@accounts-by-email.invalid`
    await database.query(`INSERT INTO auth.users (id,aud,role,email,email_confirmed_at,raw_app_meta_data,raw_user_meta_data,created_at,updated_at)
      VALUES ($1,'authenticated','authenticated',$2,now(),'{"provider":"email","providers":["email"]}','{}',now(),now())`, [id, email])
    await database.query(`INSERT INTO identity.users (id,type,display_name,email) VALUES ($1,'human',$2,$3)
      ON CONFLICT (id) DO UPDATE SET display_name = EXCLUDED.display_name, email = EXCLUDED.email`, [id, `${name}-${tag}`, email])
  }
  await database.query(`INSERT INTO identity.users (id,type,display_name,owner_user_id) VALUES ($1,'agent',$2,$3)`,
    [agent, `agent-${tag}`, own])
  await database.query('UPDATE identity.users SET removed_at=now() WHERE id=$1', [removed])
  await database.query(`CREATE OR REPLACE FUNCTION hooks.principal_live(p_actor uuid) RETURNS boolean
    LANGUAGE sql STABLE SET search_path TO 'pg_catalog' AS $hook$ SELECT p_actor <> '${closed}'::uuid $hook$`)
  return { ann: ann!, own: own!, seat: seat!, removed: removed!, closed: closed!, agent: agent!, tag, address }
}

/** The ids `identity.search_users` returns to ann, in its order. */
async function search(query: string): Promise<string[]> {
  return (await rows(query)).map(row => row.id as string)
}
async function rows(query: string): Promise<Record<string, unknown>[]> {
  await database.query('SET LOCAL role TO authenticated')
  await database.query("SELECT set_config('request.jwt.claims', $1, true)", [JSON.stringify({ sub: ids.ann, role: 'authenticated' })])
  const found = await database.query<Record<string, unknown>>('SELECT * FROM identity.search_users($1)', [query])
  await database.query('RESET role')
  return found.rows
}

/** What an extension does: replace the hook. `answer` is a query over p_email returning account ids. */
const extension = (answer: string) => database.query(`CREATE OR REPLACE FUNCTION hooks.accounts_by_email(p_email text)
  RETURNS SETOF text LANGUAGE sql STABLE SET search_path TO 'pg_catalog' AS $hook$ ${answer} $hook$`)
const everyone = () => [ids.seat, ids.removed, ids.closed, ids.agent, ids.ann].map(id => `SELECT '${id}'::text`).join(' UNION ALL ')

beforeAll(async () => {
  if (!['127.0.0.1', 'localhost', '[::1]'].includes(new URL(url).hostname)) throw new Error('accountsByEmail.test requires a disposable loopback database')
  database = new Client({ connectionString: url })
  await database.connect()
})
afterAll(async () => { await database?.end() })
beforeEach(async () => {
  await database.query(BEGIN_READING_REVISIONS)
  ids = await seed()
})
afterEach(async () => { await database.query('ROLLBACK') })

it('finds only the account that signs in with an address until an extension says otherwise', async () => {
  expect(await search(ids.address)).toEqual([ids.own])
})

const unverify = (id: string) => database.query('UPDATE auth.users SET email_confirmed_at = NULL WHERE id=$1', [id])

it('matches the sign-in address only once it is verified', async () => {
  await unverify(ids.own)
  expect(await search(ids.address)).toEqual([])
  // Still found the other ways.
  expect(await search(`own-${ids.tag}`)).toEqual([ids.own])
  await database.query('UPDATE auth.users SET email_confirmed_at = now() WHERE id=$1', [ids.own])
  expect(await search(ids.address.toUpperCase())).toEqual([ids.own])
})

/** What changing or adding an address leaves behind: the sign-in record carries it, the profile keeps what it had. */
const signInWith = (id: string, email: string) => database.query(
  'UPDATE auth.users SET email=$2, email_confirmed_at=now() WHERE id=$1', [id, email])

it('follows the sign-in address when it changes', async () => {
  const next = `next-${ids.tag}@accounts-by-email.invalid`
  await signInWith(ids.own, next)
  expect(await search(next)).toEqual([ids.own])
  expect(await search(ids.address)).toEqual([])
})

it('finds an account that signed up by phone once it has added an address', async () => {
  const id = randomUUID(), added = `added-${ids.tag}@accounts-by-email.invalid`
  await database.query(`INSERT INTO auth.users (id,aud,role,phone,phone_confirmed_at,raw_app_meta_data,raw_user_meta_data,created_at,updated_at)
    VALUES ($1,'authenticated','authenticated',$2,now(),'{"provider":"phone","providers":["phone"]}','{}',now(),now())`,
  [id, `861${String(Date.now()).slice(-10)}`])
  await database.query(`INSERT INTO identity.users (id,type,display_name) VALUES ($1,'human',$2)
    ON CONFLICT (id) DO UPDATE SET display_name = EXCLUDED.display_name`, [id, `phone-${ids.tag}`])
  expect(await search(added)).toEqual([])
  await signInWith(id, added)
  expect(await search(added)).toEqual([id])
})

it('keeps what an extension adds when the sign-in address is not verified', async () => {
  await extension(`SELECT '${ids.seat}'::text`)
  await unverify(ids.own)
  expect(await search(ids.address)).toEqual([ids.seat])
})

describe('an extension that knows the address', () => {
  beforeEach(async () => { await extension(everyone()) })

  it('adds its accounts, and only those anyone could find', async () => {
    expect((await search(ids.address)).sort()).toEqual([ids.own, ids.seat].sort())
  })

  it('returns the same columns for them as for any account', async () => {
    const found = await rows(ids.address)
    const keys = found.map(row => Object.keys(row).sort())
    expect(keys[0]).toEqual(keys[1])
    expect(keys[0]).not.toContain('email')
  })

  it('is not asked by a search for a name, a number or part of an address', async () => {
    const { rows: [number] } = await database.query<{ n: number }>('SELECT gugu_number AS n FROM identity.users WHERE id=$1', [ids.own])
    expect(await search(`own-${ids.tag}`)).toEqual([ids.own])
    expect(await search(String(number!.n))).toEqual([ids.own])
    expect(await search(ids.address.split('@')[0]!)).toEqual([])
  })
})

it('asks with the address in lower case', async () => {
  await extension(`SELECT '${ids.seat}'::text WHERE p_email = '${ids.address}'`)
  expect((await search(ids.address.toUpperCase())).sort()).toEqual([ids.own, ids.seat].sort())
})

it('lists first the account that needs no friendship', async () => {
  await extension(`SELECT '${ids.seat}'::text`)
  for (const first of [ids.seat, ids.own]) {
    await database.query(`CREATE OR REPLACE FUNCTION hooks.friendship_exempt(p_user_a text, p_user_b text)
      RETURNS boolean LANGUAGE sql STABLE SET search_path TO 'pg_catalog'
      AS $hook$ SELECT '${first}' IN (p_user_a, p_user_b) $hook$`)
    expect((await search(ids.address))[0]).toBe(first)
  }
})

it('adds nobody when the hook fails', async () => {
  await extension(`SELECT (1/0)::text`)
  expect(await search(ids.address)).toEqual([ids.own])
})

it('does not let a hook waiting for a lock hold the search', async () => {
  const key = Math.floor(Math.random() * 2 ** 31)
  await extension(`SELECT '${ids.seat}'::text FROM pg_advisory_xact_lock(${key})`)
  const holder = new Client({ connectionString: url })
  await holder.connect()
  try {
    await holder.query('SELECT pg_advisory_lock($1)', [key])
    // A search that waited for the holder would be cancelled here, which no handler swallows.
    await database.query("SET LOCAL statement_timeout = '5s'")
    expect(await search(ids.address)).toEqual([ids.own])
  } finally {
    await holder.end()
  }
  expect((await search(ids.address)).sort()).toEqual([ids.own, ids.seat].sort())
})

it('is closed to API roles', async () => {
  const { rows: open } = await database.query<{ name: string }>(`SELECT r || ':' || p.oid::regprocedure::text AS name
    FROM pg_proc p, unnest(ARRAY['anon','authenticated','service_role']) r
    WHERE p.proname = 'accounts_by_email' AND has_function_privilege(r, p.oid, 'EXECUTE')`)
  expect(open).toEqual([])
})

it('rolls back the verification condition on its own', async () => {
  await unverify(ids.own)
  await rewindLaterReleases(database, { through: 'rollback-search-by-verified-email.sql' })
  expect(await search(ids.address)).toEqual([ids.own])
})

it('rolls back to the sign-in address alone', async () => {
  await extension(`SELECT '${ids.seat}'::text`)
  await rewindLaterReleases(database, { through: 'rollback-accounts-by-email.sql' })
  const { rows: left } = await database.query<{ left: number }>(`SELECT count(*)::integer AS "left" FROM pg_proc WHERE proname = 'accounts_by_email'`)
  expect(left).toEqual([{ left: 0 }])
  const { rows: grants } = await database.query(`SELECT has_function_privilege('authenticated', f, 'EXECUTE') AS members,
      has_function_privilege('anon', f, 'EXECUTE') AS anonymous
    FROM (SELECT 'identity.search_users(text)'::regprocedure AS f) s`)
  expect(grants).toEqual([{ members: true, anonymous: false }])
  expect(await search(ids.address)).toEqual([ids.own])
})
