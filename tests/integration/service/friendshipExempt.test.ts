// hooks.friendship_exempt (20261225132000_friendship_exempt): a pair an extension exempts gets exactly what a pair of
// friends gets. Authenticated role and real JWT claims; every case rolls back.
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

/** ann owns a group and agent a1; ben and cat are outside it. Nobody is anybody's friend yet. */
async function seed() {
  const people = { ann: randomUUID(), ben: randomUUID(), cat: randomUUID() }
  const agents = { a1: randomUUID(), b1: randomUUID() }
  const group = randomUUID()
  for (const [name, id] of Object.entries(people)) {
    await database.query(`INSERT INTO auth.users (id,aud,role,email,raw_app_meta_data,raw_user_meta_data,created_at,updated_at)
      VALUES ($1,'authenticated','authenticated',$2,'{"provider":"email","providers":["email"]}','{}',now(),now())`, [id, `${id}@friendship-exempt.invalid`])
    await database.query(`INSERT INTO identity.users (id,type,display_name) VALUES ($1,'human',$2)
      ON CONFLICT (id) DO UPDATE SET display_name = EXCLUDED.display_name`, [id, name])
  }
  for (const [name, owner] of [['a1', people.ann], ['b1', people.ben]] as const) {
    await database.query(`INSERT INTO identity.users (id,type,display_name,owner_user_id) VALUES ($1,'agent',$2,$3)`, [agents[name], name, owner])
  }
  await database.query(`INSERT INTO chat.chats (id,kind,name,creator_user_id) VALUES ($1,'group','exempt',$2)`, [group, people.ann])
  await database.query(`INSERT INTO chat.chat_members (chat_id,user_id,role) VALUES ($1,$2,'owner')`, [group, people.ann])
  return { ...people, ...agents, group }
}

async function call<T = Record<string, unknown>>(as: string, sql: string, values: unknown[]): Promise<T> {
  await database.query('SET LOCAL role TO authenticated')
  await database.query("SELECT set_config('request.jwt.claims', $1, true)", [JSON.stringify({ sub: as, role: 'authenticated' })])
  const { rows } = await database.query<{ result: T }>(`SELECT ${sql} AS result`, values)
  await database.query('RESET role')
  return rows[0]!.result
}
async function refusal(as: string, sql: string, values: unknown[]): Promise<string> {
  await database.query('SAVEPOINT refused')
  try {
    await call(as, sql, values)
  } catch (error) {
    await database.query('ROLLBACK TO SAVEPOINT refused')
    return (error as Error).message
  }
  throw new Error('Expected the call to be refused, but it succeeded')
}

const DM = 'chat.open_dm($1)'
const INVITE = `chat.request_group_invitation_as($1,$2,'hello',$3)`
const INVITE_V2 = `chat.request_group_invitation_as_v2($1,$2,'hello',$3,$4)`

const befriend = (a: string, b: string) => database.query(
  'INSERT INTO identity.friendships(user_a_id,user_b_id) VALUES (LEAST($1::text,$2::text),GREATEST($1::text,$2::text))', [a, b])
/** What an extension does: replace the hook. `answer` is SQL over p_user_a and p_user_b. */
const extension = (answer: string) => database.query(`CREATE OR REPLACE FUNCTION hooks.friendship_exempt(p_user_a text, p_user_b text)
  RETURNS boolean LANGUAGE sql STABLE SET search_path TO 'pg_catalog' AS $hook$ SELECT ${answer} $hook$`)
const pairOf = (a: string, b: string) => `p_user_a IN ('${a}','${b}') AND p_user_b IN ('${a}','${b}')`

beforeAll(async () => {
  if (!['127.0.0.1', 'localhost', '[::1]'].includes(new URL(url).hostname)) throw new Error('friendshipExempt.test requires a disposable loopback database')
  database = new Client({ connectionString: url })
  await database.connect()
})
afterAll(async () => { await database?.end() })
beforeEach(async () => {
  await database.query(BEGIN_READING_REVISIONS)
  ids = await seed()
})
afterEach(async () => { await database.query('ROLLBACK') })

it('exempts nobody until an extension says so', async () => {
  expect(await refusal(ids.ann, DM, [ids.ben])).toMatch(/dm_friendship_required/)
  expect(await call(ids.ann, INVITE, [ids.group, ids.ben, ids.ann])).toMatchObject({ status: 'pending' })
})

// Needing no friendship: the same case for friends and for an exempt pair.
describe.each([
  ['friends', () => befriend(ids.ann, ids.ben)],
  ['an exempt pair', () => extension(pairOf(ids.ann, ids.ben))],
])('%s', (_name, relate) => {
  it('message each other, and nobody else', async () => {
    await relate()
    expect(await call<string>(ids.ann, DM, [ids.ben])).toEqual(expect.any(String))
    expect(await refusal(ids.ann, DM, [ids.cat])).toMatch(/dm_friendship_required/)
  })
})

// Adding to a group: an exempt person is seated at once, through the old entry and the new one. Friendship never did
// that: a friend is invited and accepts.
describe.each([
  ['the old entry', INVITE, (to: string) => [ids.group, to, ids.ann]],
  ['the confirming entry', INVITE_V2, (to: string) => [ids.group, to, ids.ann, false]],
])('an exempt pair through %s', (_name, sql, args) => {
  it('joins at once, while everyone else is invited', async () => {
    await extension(pairOf(ids.ann, ids.ben))
    await befriend(ids.ann, ids.cat)
    expect(await call(ids.ann, sql, args(ids.cat))).toMatchObject({ status: 'pending' })
    expect(await call(ids.ann, sql, args(ids.ben))).toMatchObject({ status: 'joined' })
    expect(await call(ids.ann, sql, args(ids.ben))).toMatchObject({ status: 'already_member' })
  })
})

it('keeps the group’s own rules about who may add', async () => {
  const dan = ids.cat
  await extension('true')
  await call(ids.ann, INVITE, [ids.group, ids.ben, ids.ann])
  await database.query('UPDATE chat.chats SET allow_member_invite=false WHERE id=$1', [ids.group])
  expect(await refusal(ids.ben, INVITE, [ids.group, dan, ids.ben])).toMatch(/member_invite_disabled/)
  await database.query('UPDATE chat.chats SET allow_member_invite=true, max_members=2 WHERE id=$1', [ids.group])
  expect(await refusal(ids.ben, INVITE, [ids.group, dan, ids.ben])).toMatch(/member_limit_reached/)
})

it('still asks the sandbox rule before an exempt person joins', async () => {
  await extension(pairOf(ids.ann, ids.ben))
  await database.query(`INSERT INTO identity.user_settings (user_id,scope,config) VALUES ($1,'user','{"sandbox_rule":true}')
    ON CONFLICT (user_id,scope) DO UPDATE SET config = identity.user_settings.config || EXCLUDED.config`, [ids.ann])
  await database.query(`INSERT INTO chat.chat_members (chat_id,user_id,role) VALUES ($1,$2,'member')`, [ids.group, ids.a1])
  expect(await refusal(ids.ann, INVITE, [ids.group, ids.ben, ids.ann])).toMatch(/invite_confirmation_required/)
  expect(await refusal(ids.ann, INVITE_V2, [ids.group, ids.ben, ids.ann, false])).toMatch(/invite_confirmation_required/)
  expect(await call(ids.ann, INVITE_V2, [ids.group, ids.ben, ids.ann, true])).toMatchObject({ status: 'joined' })
})

it('is asked about two live people only, so a generous extension opens nothing else', async () => {
  await extension('true')
  expect(await refusal(ids.ann, INVITE, [ids.group, ids.b1, ids.ann])).toMatch(/invitee_not_visible/)
  await database.query('UPDATE identity.users SET removed_at = now() WHERE id = $1', [ids.ben])
  expect(await refusal(ids.ann, DM, [ids.ben])).toMatch(/dm_friendship_required/)
  // A removed account is not exempt: it is invited like a stranger, never seated.
  expect(await call(ids.ann, INVITE, [ids.group, ids.ben, ids.ann])).toMatchObject({ status: 'pending' })
})

it('keeps friends, and refuses strangers in its own words, when the extension fails', async () => {
  await befriend(ids.ann, ids.cat)
  await extension('1 / 0 > 0')
  expect(await call<string>(ids.ann, DM, [ids.cat])).toEqual(expect.any(String))
  const refused = await refusal(ids.ann, DM, [ids.ben])
  expect(refused).toMatch(/dm_friendship_required/)
  expect(refused).not.toMatch(/division/)
  for (const to of [ids.cat, ids.ben]) {
    expect(await call(ids.ann, INVITE, [ids.group, to, ids.ann])).toMatchObject({ status: 'pending' })
  }
})

// Seating an exempt person writes the group's line while someone else may hold it: a send, or a join through the link.
// The line is taken before the chats row, as everywhere else (gugu-dev#2284); in the other order these deadlock.
it('seats an exempt person while others join through the link and post, without a deadlock', async () => {
  await database.query('ROLLBACK') // other sessions must see the rows
  const clients = [new Client({ connectionString: url }), new Client({ connectionString: url }), new Client({ connectionString: url })]
  await Promise.all(clients.map((client) => client.connect()))
  const made: Array<Awaited<ReturnType<typeof seed>>> = []
  const as = async (client: DatabaseClient, user: string, sql: string, values: unknown[]) => {
    await client.query('BEGIN')
    try {
      await client.query('SET LOCAL ROLE authenticated')
      await client.query("SELECT set_config('request.jwt.claims', $1, true)", [JSON.stringify({ sub: user, role: 'authenticated' })])
      await client.query(sql, values)
      await client.query('COMMIT')
    } catch (error) {
      await client.query('ROLLBACK')
      throw error
    }
  }
  const [adder, joiner, sender] = clients as [DatabaseClient, DatabaseClient, DatabaseClient]
  try {
    await database.query(`CREATE OR REPLACE FUNCTION hooks.friendship_exempt(p_user_a text, p_user_b text)
      RETURNS boolean LANGUAGE sql STABLE SET search_path TO 'pg_catalog' AS $hook$ SELECT true $hook$`)
    const failures: string[] = []
    for (let round = 0; round < 20; round++) {
      const room = await seed()
      made.push(room)
      const { rows: [link] } = await database.query<{ public_id: number; join_token: string }>(
        "UPDATE chat.chats SET join_token=$2, invite_link_enabled=true, join_mode='open' WHERE id=$1 RETURNING public_id, join_token",
        [room.group, randomUUID()])
      const results = await Promise.allSettled([
        as(adder, room.ann, `SELECT ${INVITE}`, [room.group, room.ben, room.ann]),
        as(joiner, room.cat, 'SELECT * FROM chat.join_public_group($1,$2)', [link!.public_id, link!.join_token]),
        sender.query("INSERT INTO chat.messages(id,chat_id,sender_user_id,content,content_type) VALUES($1,$2,$3,'meanwhile','text')",
          [randomUUID(), room.group, room.ann]),
      ])
      for (const result of results) if (result.status === 'rejected') failures.push((result.reason as Error).message)
    }
    expect(failures).toEqual([])
  } finally {
    await database.query(`CREATE OR REPLACE FUNCTION hooks.friendship_exempt(p_user_a text, p_user_b text)
      RETURNS boolean LANGUAGE sql STABLE SET search_path TO 'pg_catalog' AS $hook$ SELECT false $hook$`)
    for (const room of made) {
      const people = [room.ann, room.ben, room.cat]
      await database.query('DELETE FROM chat.chats WHERE id=$1', [room.group])
      await database.query('DELETE FROM identity.users WHERE owner_user_id = ANY($1)', [people])
      await database.query('DELETE FROM auth.users WHERE id = ANY($1::uuid[])', [people])
      await database.query('DELETE FROM identity.users WHERE id = ANY($1)', [people])
    }
    await Promise.all(clients.map((client) => client.end()))
    await database.query(BEGIN_READING_REVISIONS) // for afterEach
  }
}, 60_000)

it('treats a missing answer as no exemption', async () => {
  await extension('NULL::boolean')
  expect(await refusal(ids.ann, DM, [ids.ben])).toMatch(/dm_friendship_required/)
  expect(await call(ids.ann, INVITE, [ids.group, ids.ben, ids.ann])).toMatchObject({ status: 'pending' })
})

it('is closed to API roles', async () => {
  const { rows } = await database.query<{ name: string }>(`SELECT r || ':' || p.oid::regprocedure::text AS name
    FROM pg_proc p, unnest(ARRAY['anon','authenticated','service_role']) r
    WHERE p.proname = 'friendship_exempt' AND has_function_privilege(r, p.oid, 'EXECUTE')`)
  expect(rows).toEqual([])
})

it('rolls back to requiring a friendship', async () => {
  await extension('true')
  await rewindLaterReleases(database, { through: 'rollback-friendship-exempt.sql' })
  const { rows } = await database.query<{ left: number }>(`SELECT count(*)::integer AS "left" FROM pg_proc WHERE proname = 'friendship_exempt'`)
  expect(rows).toEqual([{ left: 0 }])
  const { rows: grants } = await database.query(`SELECT has_function_privilege('authenticated', v2, 'EXECUTE') AS added,
      has_function_privilege('anon', v2, 'EXECUTE') AS anonymous, has_function_privilege('authenticated', friends, 'EXECUTE') AS private
    FROM (SELECT 'chat.request_group_invitation_as_v2(text,text,text,text,boolean)'::regprocedure AS v2,
      'chat_private.require_human_friendship(text,text)'::regprocedure AS friends) f`)
  expect(grants).toEqual([{ added: true, anonymous: false, private: false }])
  expect(await refusal(ids.ann, DM, [ids.ben])).toMatch(/dm_friendship_required/)
  expect(await call(ids.ann, INVITE, [ids.group, ids.ben, ids.ann])).toMatchObject({ status: 'pending' })
})
