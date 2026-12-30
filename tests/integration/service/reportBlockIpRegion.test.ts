// 20261226179510_report_block_ip_region: blocking, reporting and IP region. Authenticated role with real JWT claims;
// every case rolls back.
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { rewindLaterReleases } from '../../support/opsRollback'
import { BEGIN_READING_REVISIONS } from '../../support/revisionTransaction'

interface DatabaseClient {
  connect(): Promise<void>
  end(): Promise<void>
  query<Row = never>(sql: string, values?: unknown[]): Promise<{ rows: Row[] }>
}
const { Client } = createRequire(import.meta.url)('pg') as { Client: new (config: { connectionString: string }) => DatabaseClient }
const url = (process.env.GUGU_INTEGRATION_DATABASE_URL ?? '').trim()

let database: DatabaseClient
let ids: Awaited<ReturnType<typeof seed>>

/** ann, ben and cat share a group; ann owns agent a1 and ben owns b1, both in it. ann and ben are friends. */
async function seed() {
  const people = { ann: randomUUID(), ben: randomUUID(), cat: randomUUID() }
  const agents = { a1: randomUUID(), b1: randomUUID() }
  const group = randomUUID()
  for (const [name, id] of Object.entries(people)) {
    await database.query(`INSERT INTO auth.users (id,aud,role,email,raw_app_meta_data,raw_user_meta_data,created_at,updated_at)
      VALUES ($1,'authenticated','authenticated',$2,'{"provider":"email","providers":["email"]}','{}',now(),now())`, [id, `${id}@block.invalid`])
    await database.query(`INSERT INTO identity.users (id,type,display_name) VALUES ($1,'human',$2)
      ON CONFLICT (id) DO UPDATE SET display_name = EXCLUDED.display_name`, [id, name])
  }
  for (const [name, owner] of [['a1', people.ann], ['b1', people.ben]] as const) {
    await database.query(`INSERT INTO identity.users (id,type,display_name,owner_user_id) VALUES ($1,'agent',$2,$3)`, [agents[name], name, owner])
  }
  await database.query(`INSERT INTO chat.chats (id,kind,name,creator_user_id) VALUES ($1,'group','blocks',$2)`, [group, people.cat])
  for (const [user, role] of [[people.cat, 'owner'], [people.ann, 'member'], [people.ben, 'member'], [agents.a1, 'member'], [agents.b1, 'member']]) {
    await database.query(`INSERT INTO chat.chat_members (chat_id,user_id,role,listen_mode) VALUES ($1,$2,$3,'active')`, [group, user, role])
  }
  await database.query(`INSERT INTO identity.friendships(user_a_id,user_b_id) VALUES (LEAST($1::text,$2::text),GREATEST($1::text,$2::text))`, [people.ann, people.ben])
  return { ...people, ...agents, group }
}

async function as<Row = Record<string, unknown>>(user: string, sql: string, values: unknown[] = []): Promise<Row[]> {
  await database.query('SET LOCAL role TO authenticated')
  await database.query("SELECT set_config('request.jwt.claims', $1, true)", [JSON.stringify({ sub: user, role: 'authenticated' })])
  try {
    return (await database.query<Row>(sql, values)).rows
  } finally {
    await database.query('RESET role').catch(() => undefined)
    await database.query("SELECT set_config('request.jwt.claims', '', true)").catch(() => undefined)
  }
}
async function refusal(user: string, sql: string, values: unknown[] = []): Promise<string> {
  await database.query('SAVEPOINT refused')
  try {
    await as(user, sql, values)
  } catch (error) {
    await database.query('ROLLBACK TO SAVEPOINT refused')
    return (error as Error).message
  }
  throw new Error('Expected the call to be refused, but it succeeded')
}

async function say(sender: string, text: string, to: string[] | null = null, chat = ids.group): Promise<string> {
  const id = randomUUID()
  await database.query(`INSERT INTO chat.messages (id,chat_id,sender_user_id,content,content_type,to_user_ids)
    VALUES ($1,$2,$3,$4,'text',$5)`, [id, chat, sender, text, to])
  return id
}
const block = (who: string, whom: string) => as(who, `INSERT INTO chat.contacts (owner_user_id,contact_user_id,state)
  VALUES ($1,$2,'blocked') ON CONFLICT (owner_user_id,contact_user_id) DO UPDATE SET state='blocked'`, [who, whom])
const unblock = (who: string, whom: string) => as(who, `UPDATE chat.contacts SET state='normal' WHERE owner_user_id=$1 AND contact_user_id=$2`, [who, whom])

/** What each way of reading the group gives this reader. */
async function read(user: string) {
  const table = (await as<{ content: string }>(user, 'SELECT content FROM chat.messages WHERE chat_id=$1 ORDER BY seq', [ids.group])).map(r => r.content)
  const history = (await as<{ content: string }>(user, 'SELECT content FROM chat.message_history_as($1) ORDER BY seq', [ids.group])).map(r => r.content)
  const search = (await as<{ content: string }>(user, `SELECT content FROM chat.message_search_as($1,'word') ORDER BY seq`, [ids.group])).map(r => r.content)
  const opened = (await as<{ result: unknown }>(user, 'SELECT chat.open_chat($1) AS result', [ids.group]))[0]!.result
  return { table, history, search, opened: JSON.stringify(opened) }
}

beforeAll(async () => {
  if (!['127.0.0.1', 'localhost', '[::1]'].includes(new URL(url).hostname)) throw new Error('reportBlockIpRegion.test requires a disposable loopback database')
  database = new Client({ connectionString: url })
  await database.connect()
})
afterAll(async () => { await database?.end() })
beforeEach(async () => {
  await database.query(BEGIN_READING_REVISIONS)
  ids = await seed()
})
afterEach(async () => { await database.query('ROLLBACK') })

describe('block', () => {
  it('hides the blocked person and their agents from the blocker only, on every read, until lifted', async () => {
    await say(ids.cat, 'word from cat')
    await say(ids.ben, 'word from ben')
    await say(ids.b1, 'word from ben agent', [])
    const all = ['word from cat', 'word from ben', 'word from ben agent']
    expect((await read(ids.ann)).history).toEqual(all)

    await block(ids.ann, ids.ben)
    for (const reader of [ids.ann, ids.a1]) {
      const seen = reader === ids.ann ? await read(reader)
        : { history: (await database.query<{ content: string }>('SELECT content FROM chat.message_history_as($1,$2) ORDER BY seq', [ids.group, ids.a1])).rows.map(r => r.content) }
      expect(seen.history).toEqual(['word from cat'])
    }
    const mine = await read(ids.ann)
    expect(mine.table).toEqual(['word from cat'])
    expect(mine.search).toEqual(['word from cat'])
    expect(mine.opened).not.toContain('word from ben')
    // Everyone else, the blocked person included, sees what they saw.
    for (const other of [ids.cat, ids.ben]) expect((await read(other)).history).toEqual(all)

    await unblock(ids.ann, ids.ben)
    expect((await read(ids.ann)).history).toEqual(all)
    expect((await read(ids.ann)).table).toEqual(all)
  })

  it('answers another member about other people the same before and after they block', async () => {
    const message = await say(ids.ben, 'word from ben')
    const reply = randomUUID()
    await database.query(`INSERT INTO chat.messages (id,chat_id,sender_user_id,content,content_type,reply_to_message_id)
      VALUES ($1,$2,$3,'word back','text',$4)`, [reply, ids.group, ids.cat, message])
    const ask = async (sql: string, values: unknown[]): Promise<string> => {
      await database.query('SAVEPOINT asked')
      try {
        return JSON.stringify(await as(ids.cat, sql, values))
      } catch (error) {
        await database.query('ROLLBACK TO SAVEPOINT asked')
        return (error as Error).message
      }
    }
    const internal: [string, unknown[]][] = [
      ['SELECT chat.whisper_visible_to(false, $1, NULL, $2)', [ids.ben, ids.ann]],
      ['SELECT chat_private.sender_blocked($1, $2)', [ids.ann, ids.ben]],
      [`SELECT chat.message_visible_at('-infinity', now(), false, $1, NULL, $2)`, [ids.ben, ids.ann]],
    ]
    const asAnn: [string, unknown[]][] = [
      ['SELECT chat.can_read_message($1, $2)', [message, ids.ann]],
      ['SELECT * FROM chat.message_reply_preview_for($1, $2)', [reply, ids.ann]],
      ['SELECT * FROM chat.messages_by_id_as($1, $2, $3)', [ids.ann, message, ids.group]],
      ['SELECT * FROM chat.message_history_as($1, $2)', [ids.group, ids.ann]],
      [`SELECT * FROM chat.message_search_as($1, 'word', $2)`, [ids.group, ids.ann]],
      ['SELECT * FROM chat.list_my_chats_as($1)', [ids.ann]],
    ]
    const answers = async () => {
      const all: string[] = []
      for (const [sql, values] of [...internal, ...asAnn]) all.push(await ask(sql, values))
      return all
    }
    const before = await answers()
    for (const answer of before.slice(0, internal.length)) expect(answer).toContain('permission denied')
    await block(ids.ann, ids.ben)
    expect(await answers()).toEqual(before)
  })

  it('hides each side’s moments from the other, and a friend’s again once lifted', async () => {
    await database.query(`INSERT INTO moments.posts (id,user_id,content) VALUES ($1,$2,'ann post'), ($3,$4,'ben post')`,
      [randomUUID(), ids.ann, randomUUID(), ids.ben])
    const posts = async (user: string) => (await as<{ content: string }>(user,
      'SELECT content FROM moments.posts WHERE user_id = ANY($1) ORDER BY content', [[ids.ann, ids.ben]])).map(r => r.content)
    expect(await posts(ids.ann)).toEqual(['ann post', 'ben post'])
    await block(ids.ann, ids.ben)
    expect(await posts(ids.ann)).toEqual(['ann post'])
    expect(await posts(ids.ben)).toEqual(['ben post'])
    await unblock(ids.ann, ids.ben)
    expect(await posts(ids.ben)).toEqual(['ann post', 'ben post'])
  })

  it('leaves the blocker the last line they may see as the preview', async () => {
    await say(ids.cat, 'from cat')
    await say(ids.ben, 'from ben')
    const preview = async (user: string) => (await database.query<{ preview: { preview: string } }>(
      'SELECT preview FROM chat_private.list_previews_of($1, ARRAY[$2])', [user, ids.group])).rows[0]?.preview.preview
    await block(ids.ann, ids.ben)
    expect(await preview(ids.ann)).toBe('from cat')
    expect(await preview(ids.cat)).toBe('from ben')
  })

  it('lets the blocked sender call neither the blocker nor their agent', async () => {
    const before = await say(ids.ben, 'before', [ids.ann])
    const calls = async (message: string) => (await database.query<{ user_id: string }>(
      'SELECT user_id FROM chat.message_calls WHERE message_id=$1', [message])).rows.map(r => r.user_id)
    const wakes = async (message: string) => (await database.query<{ agent_user_id: string }>(
      `SELECT agent_user_id FROM chat.message_agent_wakes WHERE message_id=$1
       UNION SELECT agent_user_id FROM chat.message_agent_delivery_blocks WHERE message_id=$1`, [message])).rows.map(r => r.agent_user_id)
    expect(await calls(before)).toEqual([ids.ann])

    await block(ids.ann, ids.ben)
    // What already called the blocker stops counting.
    expect(await calls(before)).toEqual([])
    const after = await say(ids.ben, 'after', [ids.ann, ids.a1, ids.cat])
    expect((await calls(after)).sort()).toEqual([ids.cat])
    expect(await wakes(after)).toEqual([])
    expect(await wakes(await say(ids.b1, 'from their agent', [ids.a1]))).toEqual([])
    expect(await wakes(await say(ids.cat, 'from cat', [ids.a1]))).toEqual([ids.a1])
  })

  it('refuses direct messages, friend requests and seating the blocker, in the directions that apply', async () => {
    await block(ids.ann, ids.ben)
    for (const [who, whom] of [[ids.ann, ids.ben], [ids.ben, ids.ann]]) {
      expect(await refusal(who!, 'SELECT chat.open_dm($1)', [whom])).toMatch(/contact_blocked/)
    }
    await database.query('DELETE FROM identity.friendships WHERE $1 IN (user_a_id,user_b_id)', [ids.ann])
    for (const [who, whom] of [[ids.ann, ids.ben], [ids.ben, ids.ann]]) {
      expect(await refusal(who!, `INSERT INTO identity.friend_requests (sender_id,receiver_id,message) VALUES ($1,$2,'hi')`, [who, whom]))
        .toMatch(/contact_blocked/)
    }
    // ben's own group: he cannot seat ann or invite her; cat still can.
    const room = randomUUID()
    await database.query(`INSERT INTO chat.chats (id,kind,name,creator_user_id) VALUES ($1,'group','bens',$2)`, [room, ids.ben])
    await database.query(`INSERT INTO chat.chat_members (chat_id,user_id,role) VALUES ($1,$2,'owner'),($1,$3,'member')`, [room, ids.ben, ids.cat])
    const seat = async (adder: string) => {
      await database.query('SAVEPOINT seat')
      await database.query("SELECT set_config('request.jwt.claims', $1, true)", [JSON.stringify({ sub: adder, role: 'authenticated' })])
      try {
        await database.query(`INSERT INTO chat.chat_members (chat_id,user_id,role) VALUES ($1,$2,'member')`, [room, ids.ann])
        return 'seated'
      } catch (error) { return (error as Error).message } finally {
        await database.query('ROLLBACK TO SAVEPOINT seat')
        await database.query("SELECT set_config('request.jwt.claims', '', true)")
      }
    }
    expect(await seat(ids.ben)).toMatch(/contact_blocked/)
    expect(await seat(ids.cat)).toBe('seated')
    await expect(database.query(`INSERT INTO chat.group_invitations (chat_id,inviter_user_id,inviter_account_user_id,invitee_user_id,decision_user_id,message)
      VALUES ($1,$2,$2,$3,$3,'hi')`, [room, ids.ben, ids.ann])).rejects.toThrow(/contact_blocked/)
  })

  it('answers someone else’s table writes about other people the same before and after they block', async () => {
    const dm = (await as<{ dm: string }>(ids.ann, 'SELECT chat.open_dm($1) AS dm', [ids.ben]))[0]!.dm
    const message = await say(ids.ann, 'word between the two', null, dm)
    await as(ids.cat, `INSERT INTO chat.contacts (owner_user_id,contact_user_id,state) VALUES ($1,$2,'normal')`, [ids.cat, ids.ann])
    const writes: [string, unknown[]][] = [
      ['INSERT INTO identity.friend_requests (sender_id,receiver_id) VALUES ($1,$2)', [ids.ben, ids.ann]],
      ['INSERT INTO identity.friend_requests (sender_id,receiver_id) VALUES ($1,$2)', [ids.ann, ids.ben]],
      // Whose agent it is: the same answer for ann's own agent and for someone else's.
      [`INSERT INTO chat.contacts (owner_user_id,contact_user_id,state) VALUES ($1,$2,'blocked')`, [ids.ann, ids.a1]],
      [`INSERT INTO chat.contacts (owner_user_id,contact_user_id,state) VALUES ($1,$2,'blocked')`, [ids.ann, ids.b1]],
      [`UPDATE chat.contacts SET owner_user_id=$1, contact_user_id=$2, state='blocked' WHERE owner_user_id=$3`, [ids.ann, ids.a1, ids.cat]],
      [`INSERT INTO chat.messages (id,chat_id,sender_user_id,content,content_type) VALUES ('${randomUUID()}',$1,$2,'x','text')`, [dm, ids.ben]],
      [`INSERT INTO chat.message_reactions (message_id,user_id,emoji) VALUES ($1,$2,'+1')`, [message, ids.ben]],
    ]
    const answers = async () => {
      const all: string[] = []
      for (const [sql, values] of writes) all.push(await refusal(ids.cat, sql, values))
      return all
    }
    const before = await answers()
    for (const answer of before) expect(answer).toContain('row-level security')
    await block(ids.ann, ids.ben)
    expect(await answers()).toEqual(before)
  })

  it('lists what I blocked, and never takes my own agent', async () => {
    await block(ids.ann, ids.ben)
    const rows = await as<{ user_id: string; display_name: string; sender_ids: string[] }>(ids.ann, 'SELECT * FROM chat.my_blocks()')
    expect(rows.map(r => [r.user_id, r.display_name, [...r.sender_ids].sort()])).toEqual([[ids.ben, 'ben', [ids.ben, ids.b1].sort()]])
    expect(await as(ids.ben, 'SELECT * FROM chat.my_blocks()')).toEqual([])
    expect(await refusal(ids.ann, `INSERT INTO chat.contacts (owner_user_id,contact_user_id,state) VALUES ($1,$2,'blocked')`, [ids.ann, ids.a1]))
      .toMatch(/cannot_block_own_agent/)
  })
})

describe('report', () => {
  const report = (who: string, kind: string, target: string, reason = 'abuse') =>
    as(who, 'SELECT chat.report($1,$2,$3,$4)', [kind, target, reason, 'note'])
  const open = async () => (await database.query<{ id: string; kind: string; snapshot: string; target_name: string; target_reports: string; message_removed: boolean }>(
    'SELECT * FROM chat.console_reports()')).rows

  it('goes from a message to the operator and the answer back to each reporter', async () => {
    const message = await say(ids.ben, 'something bad')
    await report(ids.ann, 'message', message)
    await report(ids.ann, 'message', message)
    await report(ids.cat, 'message', message)
    const rows = await open()
    expect(rows.map(r => [r.kind, r.snapshot, r.target_name, r.message_removed])).toEqual([
      ['message', 'something bad', 'ben', false], ['message', 'something bad', 'ben', false]])
    expect(await as(ids.ann, 'SELECT * FROM chat.my_report_results()')).toEqual([])

    await database.query('SELECT chat.console_handle_report($1,$2,$3)', [rows[0]!.id, 'removed', 'operator'])
    expect(await open()).toEqual([])
    expect((await read(ids.cat)).history).toEqual([])
    for (const reporter of [ids.ann, ids.cat]) {
      const results = await as<{ id: string; outcome: string; target_name: string }>(reporter, 'SELECT * FROM chat.my_report_results()')
      expect(results.map(r => [r.outcome, r.target_name])).toEqual([['removed', 'ben']])
      await as(reporter, 'SELECT chat.ack_report_results($1)', [results.map(r => r.id)])
      expect(await as(reporter, 'SELECT * FROM chat.my_report_results()')).toEqual([])
    }
    await expect(database.query('SELECT chat.console_handle_report($1,$2,$3)', [rows[0]!.id, 'banned', 'operator'])).rejects.toThrow(/report_not_open/)
  })

  it('takes a person too, and refuses what the reporter cannot see or is', async () => {
    const whisper = randomUUID()
    await database.query(`INSERT INTO chat.messages (id,chat_id,sender_user_id,content,content_type,to_user_ids,is_whisper)
      VALUES ($1,$2,$3,'secret','text',ARRAY[$4],true)`, [whisper, ids.group, ids.ben, ids.cat])
    expect(await refusal(ids.ann, 'SELECT chat.report($1,$2,$3)', ['message', whisper, 'spam'])).toMatch(/report_target_not_found/)
    expect(await refusal(ids.ann, 'SELECT chat.report($1,$2,$3)', ['user', ids.ann, 'spam'])).toMatch(/report_self/)
    expect(await refusal(ids.ann, 'SELECT chat.report($1,$2,$3)', ['user', ids.ben, 'nonsense'])).toMatch(/reports_reason_check/)
    await report(ids.ann, 'user', ids.b1)
    expect((await open()).map(r => [r.kind, r.target_name])).toEqual([['user', 'b1']])
  })

  it('outlives the accounts and is closed to clients', async () => {
    await report(ids.ann, 'message', await say(ids.ben, 'kept'))
    await database.query('DELETE FROM auth.users WHERE id = $1', [ids.ben])
    await database.query('DELETE FROM auth.users WHERE id = $1', [ids.ann])
    expect((await open()).map(r => r.snapshot)).toEqual(['kept'])
    expect(await refusal(ids.cat, 'SELECT * FROM chat.reports')).toMatch(/permission denied/)
    expect(await refusal(ids.cat, 'SELECT * FROM chat.console_reports()')).toMatch(/permission denied/)
    expect(await refusal(ids.cat, `SELECT chat.console_handle_report(gen_random_uuid(),'banned','x')`)).toMatch(/permission denied/)
  })
})

describe('IP region', () => {
  const region = async (of: string) => (await as<{ result: string | null }>(ids.cat, 'SELECT identity.ip_region_of($1) AS result', [of]))[0]!.result
  const session = (user: string, ip: string, agent: string, age: string) => database.query(
    `INSERT INTO auth.sessions (id,user_id,created_at,updated_at,ip,user_agent)
     VALUES (gen_random_uuid(),$1::uuid,now() - $4::interval,now(),$2::inet,$3)`, [user, ip, agent, age])

  it('answers from the latest app session, only for loaded ranges, and nothing before any are loaded', async () => {
    await session(ids.ann, '203.0.113.5', 'Mozilla/5.0 app', '2 hours')
    expect(await region(ids.ann)).toBeNull()
    await database.query(`INSERT INTO identity.ip_regions VALUES ('203.0.113.0','203.0.113.255','福建'),
      ('198.51.100.0','198.51.100.127','广东'), ('2001:db8::','2001:db8::ffff','上海')`)
    expect(await region(ids.ann)).toBe('福建')
    // A server signed in to the account later does not move it.
    await session(ids.ann, '198.51.100.9', 'node', '1 minute')
    expect(await region(ids.ann)).toBe('福建')
    await session(ids.ann, '198.51.100.9', 'Mozilla/5.0 phone', '1 minute')
    expect(await region(ids.ann)).toBe('广东')
    await session(ids.ben, '2001:db8::1', 'Mozilla/5.0 app', '1 minute')
    expect(await region(ids.ben)).toBe('上海')
    await session(ids.cat, '198.51.100.200', 'Mozilla/5.0 app', '1 minute')
    expect(await region(ids.cat)).toBeNull()
    expect(await region(ids.a1)).toBeNull()
    expect(await region('not-an-id')).toBeNull()
  })
})

describe('rollback', () => {
  const RELEASE = '20261226179510_report_block_ip_region'
  const shape = async () => (await database.query<{ d: string }>(`SELECT string_agg(pg_get_functiondef(f::regprocedure) || coalesce((SELECT proacl::text FROM pg_proc WHERE oid = f::regprocedure), '-'), '' ORDER BY f) AS d FROM unnest(ARRAY[
    'chat.whisper_visible_to(boolean,text,text[],text)','chat.message_visible_at(timestamptz,timestamptz,boolean,text,text[],text)',
    'chat_private.require_human_friendship(text,text)','chat.message_wakes_agent(text,text,text,text,text,boolean,boolean,text[],boolean,text,text)',
    'chat.message_call_rows(text[])','chat_private.list_previews_of(text,text[])','chat.notify_agent_of_reaction()',
    'moments.can_view_post_author(text)','chat.lock_joiner_liveness()']) f`)).rows[0]!.d
    + (await database.query<{ qual: string }>(`SELECT qual FROM pg_policies WHERE policyname = 'messages_select_member'`)).rows[0]!.qual

  it('restores the earlier rules, and the release installs again', async () => {
    // Retiring a removed agent's seats edits the same join trigger. Preserve both
    // the contact refusal and its join-request exception before and after its rollback.
    const joinCheck = async () => (await database.query<{ body: string }>(
      "SELECT pg_get_functiondef('chat.lock_joiner_liveness()'::regprocedure) AS body")).rows[0]!.body
    const before = await joinCheck()
    expect(before).toContain('contact_blocked')
    expect(before).toContain('chat.group_join_requests')
    await rewindLaterReleases(database, RELEASE)
    const restored = await joinCheck()
    expect(restored).toContain('contact_blocked')
    expect(restored).toContain('chat.group_join_requests')
    const installed = await shape()
    await rewindLaterReleases(database, { through: 'rollback-report-block-ip-region.sql' })
    const predecessor = await shape()
    expect(predecessor).not.toContain('sender_blocked')
    expect(predecessor).not.toContain('blocked_between')
    await database.query(readFileSync(new URL(`../../../supabase/migrations/${RELEASE}.sql`, import.meta.url), 'utf8'))
    expect(await shape()).toBe(installed)
  })
})
