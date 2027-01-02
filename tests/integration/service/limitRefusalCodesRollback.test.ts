import { readFileSync } from 'node:fs'
import pg from 'pg'
import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from 'vitest'
import { rewindLaterReleases } from '../../support/opsRollback'

/**
 * 20270101005000_limit_refusal_codes: the codes are asserted where each limit is tested. Here only its rollback,
 * which rewinds releases and so runs alone.
 */
const FUNCTIONS = ['chat_private.check_resource(jsonb,text,bigint,bigint)', 'chat_private.check_friend_growth()',
  'chat_private.track_group_capacity()', 'chat_private.group_denial(text,text,boolean,text)',
  'chat_private.check_group_growth(text,text,boolean,text)', 'chat.group_add_denial(text,text,text,boolean,boolean)',
  'chat.add_group_agent_v2(text,text,text,text,boolean,text,boolean)', 'chat.create_gugu_group(text,text,text,jsonb,text,text)',
  'chat.decide_group_join(text,boolean,text)', 'chat.request_group_invitation_as_v2(text,text,text,text,boolean)']

let db: pg.Client
beforeAll(async () => {
  const url = new URL(process.env.GUGU_INTEGRATION_DATABASE_URL ?? '')
  if (!['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) throw Error('limitRefusalCodesRollback requires disposable loopback PostgreSQL')
  db = new pg.Client({ connectionString: url.href }); await db.connect()
})
afterAll(async () => { await db?.end() })
beforeEach(async () => { await db.query('BEGIN') })
afterEach(async () => { await db.query('ROLLBACK') })

// The entries a signed-in client calls: redefining a function loses that grant unless it is given back.
const CALLED = ['chat.add_group_agent_v2(text,text,text,text,boolean,text,boolean)', 'chat.create_gugu_group(text,text,text,jsonb,text,text)',
  'chat.decide_group_join(text,boolean,text)', 'chat.request_group_invitation_as_v2(text,text,text,text,boolean)']
const closed = async () => (await db.query(
  "SELECT f FROM unnest($1::text[]) AS t(f) WHERE NOT has_function_privilege('authenticated',f::regprocedure,'execute')", [CALLED])).rows

const definitions = async () => (await db.query(
  'SELECT pg_get_functiondef(f::regprocedure) AS def FROM unnest($1::text[]) WITH ORDINALITY AS t(f,n) ORDER BY n', [FUNCTIONS]))
  .rows.map(row => row.def as string)

it('takes every code back, and the migration applies again on what it leaves', async () => {
  expect(await closed()).toEqual([])
  const coded = await definitions()
  await rewindLaterReleases(db, { through: 'rollback-limit-refusal-codes.sql' })
  const before = await definitions()
  expect(before.join('\n')).not.toMatch(/limit_(?:peer_friends|group_)|'limit_'/)
  expect(await closed()).toEqual([])
  expect((await db.query("SELECT to_regprocedure('chat_private.refuse_group_add(text,text,text,text)') AS f")).rows).toEqual([{ f: null }])
  await db.query(readFileSync(new URL('../../../supabase/migrations/20270101005000_limit_refusal_codes.sql', import.meta.url), 'utf8'))
  expect(await definitions()).toEqual(coded)
  expect(await closed()).toEqual([])
})
