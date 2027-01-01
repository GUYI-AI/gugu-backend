import { randomUUID } from 'node:crypto'
import { createClient } from '@supabase/supabase-js'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { RATE_TIERS } from '../../../supabase/functions/_shared/serve.ts'

// Request rates: every write with a sign-in passes identity.request_gate and is counted; a function of an exposed schema
// has to declare its tier. Runs alone: it changes the tiers every request is counted against.
const url = process.env.GUGU_INTEGRATION_SUPABASE_URL ?? ''
const anon = process.env.VITE_SUPABASE_ANON_KEY ?? ''
const service = process.env.GUGU_INTEGRATION_SERVICE_ROLE_KEY ?? ''
const databaseUrl = process.env.GUGU_INTEGRATION_DATABASE_URL ?? ''
const options = { auth: { autoRefreshToken: false, persistSession: false } }
const probe = 'rate_probe_' + randomUUID().slice(0, 8)

let db: pg.Client
const made: string[] = []

async function account() {
  const email = `${randomUUID()}@request-rate.invalid`, password = `Test-${randomUUID()}`
  const created = await createClient(url, service, options).auth.admin.createUser({ email, password, email_confirm: true })
  if (created.error) throw created.error
  made.push(created.data.user.id)
  const signed = await createClient(url, anon, options).auth.signInWithPassword({ email, password })
  if (signed.error) throw signed.error
  return { id: created.data.user.id, token: signed.data.session.access_token }
}
async function call(token: string | null, name: string, { method = 'POST', key = anon } = {}) {
  const response = await fetch(`${url}/rest/v1/rpc/${name}`, {
    method, headers: { apikey: key, authorization: `Bearer ${token ?? key}`, 'content-type': 'application/json' },
    ...method === 'POST' ? { body: '{}' } : {},
  })
  const body = await response.json().catch(() => null) as { code?: string; details?: string } | null
  return { status: response.status, code: body?.code, retry: response.headers.get('retry-after') }
}
const counted = async (id: string) => (await db.query(
  'SELECT endpoint, refused FROM identity.request_log WHERE account=$1 ORDER BY at', [id])).rows as { endpoint: string; refused: boolean }[]
const tier = (perMinute: number, burst: number, enforce: boolean) => db.query(
  "UPDATE identity.rate_tiers SET per_minute=$1, burst=$2, enforce=$3 WHERE tier='default'", [perMinute, burst, enforce])

/** A function added the way a later migration would add one, with no rate code of its own. */
async function addProbe(name: string, volatility: 'VOLATILE' | 'STABLE', body = 'SELECT 1') {
  await db.query(`CREATE FUNCTION public.${name}() RETURNS void LANGUAGE sql ${volatility} AS $$ ${body} $$`)
  await db.query(`GRANT EXECUTE ON FUNCTION public.${name}() TO authenticated, anon, service_role; NOTIFY pgrst, 'reload schema'`)
  for (const deadline = Date.now() + 15_000; (await call(null, name, { key: service })).status === 404;) {
    if (Date.now() > deadline) throw Error('The Data API did not see ' + name)
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
}

beforeAll(async () => {
  for (const value of [url, databaseUrl]) {
    if (!['127.0.0.1', 'localhost', '[::1]'].includes(new URL(value).hostname)) throw Error('Rate checks require an isolated loopback installation')
  }
  db = new pg.Client({ connectionString: databaseUrl })
  await db.connect()
})
afterAll(async () => {
  await db?.query(`DROP FUNCTION IF EXISTS public.${probe}(), public.${probe}_stable(), public.${probe}_slow()`)
  for (const id of made) await createClient(url, service, options).auth.admin.deleteUser(id)
  await db?.end()
})

describe('every function declares a rate tier', () => {
  it('in every schema the Data API exposes', async () => {
    const { rows: [setting] } = await db.query(`SELECT split_part(c, '=', 2) AS schemas FROM pg_db_role_setting s, unnest(s.setconfig) c
      WHERE s.setrole='authenticator'::regrole AND c LIKE 'pgrst.db\\_schemas=%'`)
    const exposed = (setting.schemas as string).split(',').map((name) => name.trim())
    const { rows } = await db.query(`SELECT DISTINCT n.nspname || '.' || p.proname AS name
      FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
      WHERE n.nspname = ANY($1) AND p.prorettype NOT IN ('trigger'::regtype, 'event_trigger'::regtype)
        AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid='pg_proc'::regclass AND d.objid=p.oid AND d.deptype='e')
        AND NOT EXISTS (SELECT 1 FROM identity.rate_functions f WHERE f.function = n.nspname || '.' || p.proname)
      ORDER BY 1`, [exposed])
    const missing = rows.map((row) => row.name as string)
    const tiers = (await db.query('SELECT tier, per_minute, burst FROM identity.rate_tiers ORDER BY tier')).rows
    expect(missing, [
      'These functions declare no rate tier. In the migration that creates each one, after it, add:',
      ...missing.map((name) => `  SELECT identity.rate_limit('${name}', 'default');`),
      'Tiers: ' + tiers.map((t) => `'${t.tier}' (${t.per_minute}/min, burst ${t.burst})`).join(', ') + '. Do not change this test.',
    ].join('\n')).toEqual([])
    expect(tiers.map((t) => t.tier)).toEqual([...RATE_TIERS].sort())
  })

  it('and the send functions declare the send tier', async () => {
    const { rows } = await db.query("SELECT function FROM identity.rate_functions WHERE tier='send' ORDER BY 1")
    expect(rows.map((row) => row.function)).toEqual(['chat.send_message_idempotent', 'chat.send_message_with_overlays'])
  })
})

describe('the gate counts writes', () => {
  it('is the Data API pre-request', async () => {
    const { rows } = await db.query(`SELECT c FROM pg_db_role_setting s, unnest(s.setconfig) c
      WHERE s.setrole='authenticator'::regrole AND c LIKE 'pgrst.db\\_pre\\_request=%'`)
    expect(rows.map((row) => row.c)).toEqual(['pgrst.db_pre_request=identity.request_gate'])
  })

  it('counts a new function that has no rate code, and refuses it once its tier says so', async () => {
    await addProbe(probe, 'VOLATILE')
    const who = await account()
    await tier(2, 2, false)
    try {
      for (let i = 0; i < 3; i++) expect((await call(who.token, probe)).status).toBe(204)
      // Not enforced: all three ran, and the third is marked as the one that would have been refused.
      expect(await counted(who.id)).toEqual([false, false, true].map((refused) => ({ endpoint: `public/rpc/${probe}`, refused })))
      await tier(2, 2, true)
      const refused = await call(who.token, probe)
      expect(refused).toMatchObject({ status: 429, code: 'PT429' })
      expect(Number(refused.retry)).toBeGreaterThan(0)
      expect(Number(refused.retry)).toBeLessThanOrEqual(60)
      expect((await call((await account()).token, probe)).status).toBe(204)
    } finally {
      await tier(600, 200, false)
    }
  })

  it('counts nothing for a read, a STABLE function, or a key that names no account', async () => {
    await addProbe(probe + '_stable', 'STABLE')
    const who = await account()
    expect((await call(who.token, probe + '_stable')).status).toBe(204)
    expect((await call(who.token, probe + '_stable', { method: 'GET' })).status).toBe(204)
    const before = (await db.query('SELECT count(*) FROM identity.request_log')).rows[0].count
    expect((await call(null, probe, { key: service })).status).toBe(204)
    expect((await call(null, probe)).status).toBe(204)
    expect((await db.query('SELECT count(*) FROM identity.request_log')).rows[0].count).toBe(before)
    expect(await counted(who.id)).toEqual([])
  })

  it('does not queue one account\'s calls behind each other', async () => {
    await addProbe(probe + '_slow', 'VOLATILE', 'SELECT pg_sleep(1)')
    const who = await account()
    const started = Date.now()
    const answers = await Promise.all([1, 2, 3, 4].map(() => call(who.token, probe + '_slow')))
    expect(answers.map((a) => a.status)).toEqual([204, 204, 204, 204])
    expect(Date.now() - started).toBeLessThan(3000)
    expect(await counted(who.id)).toHaveLength(4)
  })

  it('lets the request through when counting itself fails', async () => {
    const who = await account()
    await db.query('ALTER TABLE identity.request_log ADD CONSTRAINT request_rate_test_fault CHECK (false) NOT VALID')
    try {
      expect((await call(who.token, probe)).status).toBe(204)
    } finally {
      await db.query('ALTER TABLE identity.request_log DROP CONSTRAINT request_rate_test_fault')
    }
    expect(await counted(who.id)).toEqual([])
  })

  it('rolls the log up by minute and drops what is old', async () => {
    const id = randomUUID()
    await db.query(`INSERT INTO identity.request_log SELECT $1, 'public/rpc/x', date_trunc('minute', now()) - interval '5 minutes', n = 3
      FROM generate_series(1, 3) n`, [id])
    await db.query("INSERT INTO identity.request_minutes VALUES ($1, 'public/rpc/x', now() - interval '15 days', 1, 0)", [id])
    await db.query((await db.query("SELECT command FROM cron.job WHERE jobname='request-rate-rollup'")).rows[0].command)
    expect((await db.query('SELECT requests, refused FROM identity.request_minutes WHERE account=$1', [id])).rows)
      .toEqual([{ requests: 3, refused: 1 }])
    expect(await counted(id)).toEqual([])
  })
})
