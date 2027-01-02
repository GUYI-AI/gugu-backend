// hooks.file_saved (20270101005300_file_saved_hook): what an extension hears when a person saves a file. Every case rolls back.
import { createRequire } from 'node:module'
import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from 'vitest'

interface DatabaseClient {
  connect(): Promise<void>
  end(): Promise<void>
  query<Row = never>(sql: string, values?: unknown[]): Promise<{ rows: Row[] }>
}
const { Client } = createRequire(import.meta.url)('pg') as { Client: new (config: { connectionString: string }) => DatabaseClient }
const url = (process.env.GUGU_INTEGRATION_DATABASE_URL ?? '').trim()

let db: DatabaseClient
beforeAll(async () => {
  db = new Client({ connectionString: url })
  await db.connect()
})
afterAll(async () => { await db?.end() })
beforeEach(async () => { await db.query('BEGIN') })
afterEach(async () => { await db.query('ROLLBACK') })

const tell = async () => {
  await db.query('SET LOCAL ROLE service_role')
  await db.query(`SELECT chat.file_saved('someone','{"message_id":"m"}')`)
  await db.query('RESET ROLE')
}

it('passes who saved what to the hook, and a hook that fails stops nothing', async () => {
  await tell()
  await db.query('CREATE TEMP TABLE told(who text, ref jsonb)')
  await db.query(`CREATE OR REPLACE FUNCTION hooks.file_saved(p_user_id text, p_ref jsonb) RETURNS void
    LANGUAGE sql SECURITY DEFINER AS $$ INSERT INTO pg_temp.told VALUES(p_user_id,p_ref) $$`)
  await tell()
  expect((await db.query('SELECT who, ref FROM told')).rows).toEqual([{ who: 'someone', ref: { message_id: 'm' } }])
  await db.query(`CREATE OR REPLACE FUNCTION hooks.file_saved(p_user_id text, p_ref jsonb) RETURNS void
    LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'broken'; END $$`)
  await tell()
})

it('is the server\'s to call', async () => {
  const { rows } = await db.query(`SELECT role,
      has_function_privilege(role,'chat.file_saved(text,jsonb)','EXECUTE') AS tells,
      has_function_privilege(role,'hooks.file_saved(text,jsonb)','EXECUTE') AS hears
    FROM unnest(ARRAY['anon','authenticated','service_role']) role`)
  expect(rows).toEqual([
    { role: 'anon', tells: false, hears: false },
    { role: 'authenticated', tells: false, hears: false },
    { role: 'service_role', tells: true, hears: false },
  ])
})
