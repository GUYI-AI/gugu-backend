// 20270101005700_capabilities_for_service_role: a server's own tools may ask what it offers. Every case rolls back.
import { readFileSync } from 'node:fs'
import pg from 'pg'
import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from 'vitest'

let db: pg.Client
beforeAll(async () => {
  const url = new URL(process.env.GUGU_INTEGRATION_DATABASE_URL ?? '')
  if (!['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) throw Error('capabilities grant requires disposable loopback PostgreSQL')
  db = new pg.Client({ connectionString: url.href }); await db.connect()
})
afterAll(async () => { await db?.end() })
beforeEach(async () => { await db.query('BEGIN') })
afterEach(async () => { await db.query('ROLLBACK') })

const release = readFileSync(new URL('../../../supabase/migrations/20270101005700_capabilities_for_service_role.sql', import.meta.url), 'utf8')
async function ask() {
  await db.query('SET LOCAL ROLE service_role')
  const { rows } = await db.query('SELECT public.capabilities() AS answer')
  await db.query('RESET ROLE')
  return rows[0].answer
}

it('lets the service role ask on a database whose default privileges name no client role', async () => {
  // Tightened defaults, then the function as a release makes it there: only the grants a release writes out.
  await db.query('ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public REVOKE EXECUTE ON FUNCTIONS FROM anon, authenticated, service_role')
  const { rows: [{ definition }] } = await db.query("SELECT pg_get_functiondef('public.capabilities()'::regprocedure) AS definition")
  await db.query('DROP FUNCTION public.capabilities()')
  await db.query(definition)
  await db.query('REVOKE ALL ON FUNCTION public.capabilities() FROM PUBLIC')
  await db.query('GRANT EXECUTE ON FUNCTION public.capabilities() TO anon, authenticated')
  await db.query('SAVEPOINT refused')
  await expect(ask()).rejects.toThrow('permission denied for function capabilities')
  await db.query('ROLLBACK TO SAVEPOINT refused')
  await db.query(release)
  expect(await ask()).toHaveProperty('capabilities')
})
