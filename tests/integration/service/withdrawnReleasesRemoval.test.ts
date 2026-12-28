// The release that takes out what the withdrawn phone sign-in and terms consent releases left in a database. It runs on
// three kinds of database: both installed, only phone sign-in installed, neither. Every case is rolled back.
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import pg from 'pg'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { rewindLaterReleases } from '../../support/opsRollback'

const read = (path: string) => readFileSync(new URL('../../../' + path, import.meta.url), 'utf8')
const removal = read('supabase/migrations/20261225081000_phone_sign_in_and_terms_consent_removed.sql')
const phone = read('tests/fixtures/withdrawn-releases/20261225010000_sign_in_by_phone.sql')
const consent = read('tests/fixtures/withdrawn-releases/20261225050000_terms_consent.sql')

const db = new pg.Client({ connectionString: process.env.GUGU_INTEGRATION_DATABASE_URL })

async function state() {
  const { rows } = await db.query(`SELECT
      (SELECT string_agg(p.oid::regprocedure::text || ' ' || md5(pg_get_functiondef(p.oid)), ',' ORDER BY p.oid::regprocedure::text)
         FROM pg_proc p WHERE p.pronamespace = 'account_deletion_private'::regnamespace AND p.prokind = 'f') AS functions,
      to_regclass('identity.terms_consents')::text AS consents,
      (SELECT count(*)::int FROM pg_proc WHERE proname = 'record_terms_consent') AS recorders`)
  return rows[0] as { functions: string; consents: string | null; recorders: number }
}

describe('removal of the withdrawn phone sign-in and terms consent releases', () => {
  beforeAll(() => db.connect())
  afterAll(() => db.end())
  // 20261226179500_sign_in_by_phone puts phone sign-in back under its own name: the removal is tried on a database
  // without it, as it first ran.
  beforeEach(async () => {
    await db.query('BEGIN')
    await rewindLaterReleases(db, { through: 'rollback-sign-in-by-phone.sql' })
  })
  afterEach(() => db.query('ROLLBACK'))

  it.each([
    ['both were installed', [phone, consent]],
    ['only phone sign-in was installed', [phone]],
    ['neither was installed', []],
  ])('leaves the database as it was before them where %s', async (_name, installed) => {
    const before = await state()
    expect(before.consents).toBeNull()
    for (const sql of installed) await db.query(sql)
    if (installed.length) expect(await state()).not.toEqual(before)
    await db.query(removal)
    expect(await state()).toEqual(before)
  })

  it('stops where somebody recorded a consent', async () => {
    await db.query(consent)
    const user = randomUUID()
    await db.query("INSERT INTO auth.users(id,aud,role,email,email_confirmed_at,created_at) VALUES($1,'authenticated','authenticated',$2,now(),now())", [user, user + '@removal.invalid'])
    await db.query("INSERT INTO identity.terms_consents(user_id,terms_version,adult_statement_version) VALUES($1,'1','1')", [user])
    await expect(db.query(removal)).rejects.toThrow('identity.terms_consents holds consents')
  })

  it('stops where a patched function is not what the phone release left', async () => {
    await db.query(phone)
    const { rows } = await db.query("SELECT pg_get_functiondef('account_deletion_private.operation_caller_is_current(uuid,uuid,text)'::regprocedure) AS definition")
    const definition = rows[0].definition as string
    const altered = definition.replace('AS $function$', 'AS $function$ -- altered')
    expect(altered).not.toBe(definition)
    await db.query(altered)
    await expect(db.query(removal)).rejects.toThrow('Unexpected successor')
  })
})
