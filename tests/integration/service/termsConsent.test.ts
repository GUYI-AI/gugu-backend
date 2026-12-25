import { randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'

/**
 * identity.terms_consents (migration 20261225050000): the server records that a person agreed to a version of the terms
 * and of the 18-or-over statement. The account cannot write, change or remove the record itself, and sees only its own.
 * Every case runs inside BEGIN…ROLLBACK.
 */
interface DatabaseClient {
  connect(): Promise<void>
  end(): Promise<void>
  query<Row = Record<string, unknown>>(sql: string, values?: unknown[]): Promise<{ rows: Row[] }>
}
const { Client } = createRequire(import.meta.url)('pg') as {
  Client: new (config: { connectionString: string }) => DatabaseClient
}
let database: DatabaseClient
let person: string
let other: string

async function asRole(role: 'authenticated' | 'anon' | 'service_role', id?: string) {
  await database.query(`SET LOCAL role TO ${role}`)
  await database.query("SELECT set_config('request.jwt.claims', $1, true)", [JSON.stringify(id ? { sub: id, role } : { role })])
}
async function asOwner() {
  await database.query('RESET role')
}
async function human(): Promise<string> {
  const id = randomUUID()
  await database.query(`INSERT INTO auth.users (id,aud,role,email,raw_app_meta_data,raw_user_meta_data,created_at,updated_at)
    VALUES ($1,'authenticated','authenticated',$2,'{"provider":"email","providers":["email"]}','{}',now(),now())`,
  [id, `${id}@terms-consent.invalid`])
  await database.query(`INSERT INTO identity.users (id, type, display_name) VALUES ($1,'human','Person')
    ON CONFLICT (id) DO NOTHING`, [id])
  return id
}
const AGREE = 'SELECT identity.record_terms_consent($1,$2)::text AS at'
async function agree(id: string, terms = 'cn-1', adult = 'cn-1'): Promise<string> {
  await asRole('authenticated', id)
  const { rows } = await database.query<{ at: string }>(AGREE, [terms, adult])
  await asOwner()
  return rows[0]!.at
}
const rowsOf = async (id: string) => (await database.query<{ terms: string; adult: string }>(
  `SELECT terms_version AS terms, adult_statement_version AS adult FROM identity.terms_consents
    WHERE user_id = $1 ORDER BY 1, 2`, [id])).rows.map((row) => `${row.terms}/${row.adult}`)
/** The error a statement raises, without losing the transaction. */
async function refusal(sql: string, values: unknown[] = []): Promise<string> {
  await database.query('SAVEPOINT refused')
  try {
    await database.query(sql, values)
  } catch (error) {
    await database.query('ROLLBACK TO SAVEPOINT refused')
    return (error as Error).message
  }
  await database.query('RELEASE SAVEPOINT refused')
  return 'allowed'
}

beforeAll(async () => {
  const url = new URL(process.env.GUGU_INTEGRATION_DATABASE_URL ?? process.env.GUGU_DATABASE_URL ?? '')
  if (!['postgres:', 'postgresql:'].includes(url.protocol) || !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) {
    throw new Error('termsConsent.test requires a loopback PostgreSQL database')
  }
  database = new Client({ connectionString: url.href })
  await database.connect()
})
afterAll(async () => { await database?.end() })
beforeEach(async () => {
  await database.query('BEGIN')
  person = await human()
  other = await human()
})
afterEach(async () => { await database?.query('ROLLBACK') })

describe('the server records the agreement', () => {
  it('writes one row with the server’s time, and answers that first time again', async () => {
    const { rows } = await database.query<{ now: string }>('SELECT now()::text AS now')
    expect(await agree(person)).toBe(rows[0]!.now)
    await database.query("UPDATE identity.terms_consents SET agreed_at = '2020-01-01Z' WHERE user_id = $1", [person])
    expect(await agree(person)).toMatch(/^20(19-12-31|20-01-01)/)
    expect(await rowsOf(person)).toEqual(['cn-1/cn-1'])
  })

  it('adds a row when either version moves', async () => {
    await agree(person)
    await agree(person, 'cn-2', 'cn-1')
    await agree(person, 'cn-2', 'cn-2')
    expect(await rowsOf(person)).toEqual(['cn-1/cn-1', 'cn-2/cn-1', 'cn-2/cn-2'])
  })

  it('lets the account read its own rows and write none of them', async () => {
    await agree(person)
    await agree(other)
    await asRole('authenticated', person)
    const { rows } = await database.query<{ user_id: string }>('SELECT user_id FROM identity.terms_consents')
    expect(rows.map((row) => row.user_id)).toEqual([person])
    for (const sql of [
      "INSERT INTO identity.terms_consents (user_id,terms_version,adult_statement_version,agreed_at) VALUES ($1,'cn-9','cn-9','2020-01-01Z')",
      "UPDATE identity.terms_consents SET agreed_at = '2020-01-01Z' WHERE user_id = $1",
      'DELETE FROM identity.terms_consents WHERE user_id = $1',
    ]) expect(await refusal(sql, [person])).toMatch(/permission denied/)
  })

  it('takes a record from nobody who is not signed in as a person', async () => {
    await asRole('anon')
    expect(await refusal(AGREE, ['cn-1', 'cn-1'])).toMatch(/permission denied/)
    await asRole('service_role')
    expect(await refusal(AGREE, ['cn-1', 'cn-1'])).toMatch(/permission denied/)
    expect(await refusal("DELETE FROM identity.terms_consents")).toMatch(/permission denied/)
    await asRole('authenticated', randomUUID())
    expect(await refusal(AGREE, ['cn-1', 'cn-1'])).toMatch(/Sign in to agree/)
    await asRole('authenticated', person)
    expect(await refusal(AGREE, ['', 'cn-1'])).toMatch(/check constraint/)
  })

  it('goes with the account when it is erased', async () => {
    await agree(person)
    await agree(other)
    await database.query('SELECT identity.erase_human_account($1,$2)', [person, `${person}@terms-consent.invalid`])
    expect([await rowsOf(person), await rowsOf(other)]).toEqual([[], ['cn-1/cn-1']])
  })
})
