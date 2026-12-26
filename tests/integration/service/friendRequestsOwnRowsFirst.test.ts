// 20261226040000_friend_requests_own_rows_first: a read of friend requests works on the caller's rows only, and who may
// read or send which request is the same before and after. The table of cases runs under both rules.
import { randomUUID } from 'node:crypto'
import pg from 'pg'
import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from 'vitest'
import { rewindLaterReleases } from '../../support/opsRollback'

let db: pg.Client
beforeAll(async () => {
  const url = new URL(process.env.GUGU_INTEGRATION_DATABASE_URL ?? '')
  if (!['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) throw Error('friendRequestsOwnRowsFirst requires disposable loopback PostgreSQL')
  db = new pg.Client({ connectionString: url.href }); await db.connect()
})
afterAll(async () => { await db?.end() })
beforeEach(async () => { await db.query('BEGIN') })
afterEach(async () => { await db.query('ROLLBACK') })

const PEOPLE = ['sender', 'receiver', 'agentOwner', 'stranger', 'removed', 'closed'] as const
const AGENTS = ['agent', 'archivedAgent', 'removedAgent', 'closedAgent'] as const
type Who = typeof PEOPLE[number] | typeof AGENTS[number]
const STATUSES = ['pending', 'accepted', 'rejected'] as const
// from, to, and who reads it. `removed` left; `closed` is an account an extension closed
// (hooks.principal_live); `closedAgent` belongs to it.
const CASES: [Who, Who, Who[]][] = [
  ['sender', 'receiver', ['sender', 'receiver']],
  ['sender', 'agent', ['sender', 'agentOwner']],
  ['agentOwner', 'agent', ['agentOwner']],
  ['sender', 'archivedAgent', ['sender', 'agentOwner']],
  ['sender', 'removedAgent', []],
  ['sender', 'closedAgent', []],
  ['sender', 'removed', []],
  ['removed', 'receiver', []],
  ['sender', 'closed', []],
  ['closed', 'receiver', []],
]
let id: Record<Who, string>
let expected: Record<string, string[]>

async function people() {
  id = Object.fromEntries([...PEOPLE, ...AGENTS].map((who) => [who, randomUUID()])) as Record<Who, string>
  for (const who of PEOPLE) {
    await db.query("INSERT INTO auth.users(id, aud, role, email) VALUES ($1, 'authenticated', 'authenticated', $2)", [id[who], id[who] + '@gugu.test'])
    await db.query("INSERT INTO identity.users(id, type, display_name) VALUES ($1, 'human', $2) ON CONFLICT (id) DO NOTHING", [id[who], who])
  }
  for (const who of AGENTS) {
    await db.query("INSERT INTO identity.users(id, type, display_name, owner_user_id) VALUES ($1, 'agent', $2, $3)",
      [id[who], who, id[who === 'closedAgent' ? 'closed' : 'agentOwner']])
  }
}
async function requests() {
  expected = Object.fromEntries(PEOPLE.map((who) => [who, []]))
  for (const [from, to, readers] of CASES) for (const status of STATUSES) {
    await db.query('INSERT INTO identity.friend_requests(id, sender_id, receiver_id, status) VALUES ($1, $2, $3, $4)',
      [randomUUID(), id[from], id[to], status])
    for (const who of readers) expected[who]!.push(`${from} -> ${to} ${status}`)
  }
}
async function someLeave() {
  await db.query('UPDATE identity.users SET removed_at = now() WHERE id = ANY($1)', [[id.removed, id.removedAgent]])
  await db.query('UPDATE identity.users SET session_archived_at = now() WHERE id = $1', [id.archivedAgent])
  await db.query(`CREATE OR REPLACE FUNCTION hooks.principal_live(p_actor uuid) RETURNS boolean LANGUAGE sql STABLE
    SET search_path TO 'pg_catalog' AS $$ SELECT p_actor <> '${id.closed}' $$`)
}
async function as<T extends pg.QueryResultRow>(who: Who, sql: string, values: unknown[] = []) {
  await db.query("SELECT set_config('request.jwt.claims', $1, true)", [JSON.stringify({ sub: id[who], role: 'authenticated' })])
  await db.query('SET LOCAL ROLE authenticated')
  const { rows } = await db.query<T>(sql, values)
  await db.query('RESET ROLE')
  return rows
}
async function whoReadsWhat() {
  const name = Object.fromEntries(Object.entries(id).map(([who, value]) => [value, who]))
  const seen: Record<string, string[]> = {}
  for (const who of PEOPLE) {
    const rows = await as<{ sender_id: string; receiver_id: string; status: string }>(who, 'SELECT sender_id, receiver_id, status FROM identity.friend_requests')
    seen[who] = rows.map((row) => `${name[row.sender_id]} -> ${name[row.receiver_id]} ${row.status}`).sort()
  }
  return seen
}
/** Which new requests the server takes, each tried and undone. */
async function whoMaySend() {
  const answers: Record<string, string> = {}
  for (const [as_, from, to] of [['stranger', 'stranger', 'receiver'], ['stranger', 'sender', 'receiver'], ['stranger', 'stranger', 'removed'],
    ['stranger', 'stranger', 'closed'], ['stranger', 'stranger', 'agent'], ['removed', 'removed', 'receiver']] as [Who, Who, Who][]) {
    await db.query('SAVEPOINT send')
    answers[`${as_}: ${from} -> ${to}`] = await as(as_, 'INSERT INTO identity.friend_requests(sender_id, receiver_id) VALUES ($1, $2)', [id[from], id[to]])
      .then(() => 'taken', (error: { code: string }) => error.code)
    await db.query('ROLLBACK TO SAVEPOINT send')
  }
  return answers
}
const SENT = {
  'stranger: stranger -> receiver': 'taken', 'stranger: sender -> receiver': '42501', 'stranger: stranger -> removed': '42501',
  'stranger: stranger -> closed': '42501', 'stranger: stranger -> agent': '42501', 'removed: removed -> receiver': '42501',
}
const sorted = () => Object.fromEntries(Object.entries(expected).map(([who, rows]) => [who, rows.sort()]))

it('shows and takes the same requests before and after', async () => {
  await people(); await requests(); await someLeave()
  expect(await whoReadsWhat()).toEqual(sorted())
  expect(await whoMaySend()).toEqual(SENT)
  await rewindLaterReleases(db, { through: 'rollback-friend-requests-own-rows-first.sql' })
  expect(await whoReadsWhat()).toEqual(sorted())
  expect(await whoMaySend()).toEqual(SENT)
})

it('asks whether an account is live for the caller\'s requests only, however many others there are', async () => {
  await people()
  await db.query("INSERT INTO identity.friend_requests(sender_id, receiver_id, status) SELECT $1, $2, 'accepted' FROM generate_series(1, 300)", [id.stranger, id.agent])
  await db.query("INSERT INTO identity.friend_requests(sender_id, receiver_id, status) SELECT $1, $2, 'accepted' FROM generate_series(1, 2)", [id.sender, id.receiver])
  await db.query('CREATE SEQUENCE public.live_checks; GRANT USAGE ON SEQUENCE public.live_checks TO PUBLIC')
  await db.query(`CREATE OR REPLACE FUNCTION identity.user_is_live(p_user_id text) RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog' AS $$ SELECT nextval('public.live_checks') > 0 $$;
    GRANT EXECUTE ON FUNCTION identity.user_is_live(text) TO authenticated`)
  const checks = async () => {
    await db.query("SELECT setval('public.live_checks', 1, false)")
    const rows = await as('receiver', "SELECT id FROM identity.friend_requests WHERE status <> 'pending' AND sender_id <> $1", [id.receiver])
    const { rows: [counted] } = await db.query<{ n: number }>('SELECT (CASE WHEN is_called THEN last_value ELSE 0 END)::int AS n FROM public.live_checks')
    return { rows: rows.length, checks: counted!.n }
  }
  expect(await checks()).toEqual({ rows: 2, checks: 4 })
  await rewindLaterReleases(db, { through: 'rollback-friend-requests-own-rows-first.sql' })
  expect((await checks()).checks).toBeGreaterThanOrEqual(604)
})
