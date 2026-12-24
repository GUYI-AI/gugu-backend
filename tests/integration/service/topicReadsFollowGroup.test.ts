import { randomUUID } from 'node:crypto'
import pg from 'pg'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'

/**
 * A topic is a compartment of its group (20261214023700): a member of the source group without a topic seat reads and
 * opens the topic, sees its members and their read positions, its messages' deliveries and reactions, and joins its
 * channel, and its announcements, tasks, outputs and decisions. Whoever is not in
 * the source group is refused all of it.
 * Each test runs in a transaction that is rolled back.
 */
let db: pg.Client
beforeAll(async () => {
  const url = new URL(process.env.GUGU_INTEGRATION_DATABASE_URL ?? '')
  if (!['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) throw Error('topicReadsFollowGroup requires disposable loopback PostgreSQL')
  db = new pg.Client({ connectionString: url.href }); await db.connect()
})
beforeEach(async () => {
  await db.query('BEGIN'); await db.query("SET LOCAL statement_timeout='20s'")
})
afterEach(async () => { await db.query('ROLLBACK') })
afterAll(async () => { await db?.end() })

type Actor = { user: string; session: string }
async function personal(): Promise<Actor> {
  const user = randomUUID(), session = randomUUID()
  await db.query(`INSERT INTO auth.users(id,aud,role,email,email_confirmed_at,created_at,raw_app_meta_data)
    VALUES($1,'authenticated','authenticated',$2,now(),now(),'{}')`, [user, `p-${user}@topic-reads.invalid`])
  await db.query('INSERT INTO auth.sessions(id,user_id,created_at,updated_at) VALUES($1,$2,now(),now())', [session, user])
  await db.query("INSERT INTO identity.users(id,type,display_name) VALUES ($1,'human','topic reads') ON CONFLICT (id) DO NOTHING", [user])
  return { user, session }
}
/** Run `sql` as the actor (the claims its access token carries); an error comes back as { error }. */
async function as<T = any>(actor: Actor, sql: string, values: unknown[] = []): Promise<T[] | { error: string }> {
  await db.query('SAVEPOINT actor')
  try {
    await db.query("SELECT set_config('request.jwt.claims', $1, true)", [JSON.stringify({ sub: actor.user, role: 'authenticated',
      session_id: actor.session, app_metadata: {} })])
    await db.query('SET LOCAL ROLE authenticated')
    return (await db.query(sql, values)).rows as T[]
  } catch (error) { return { error: (error as Error).message } } finally { await db.query('ROLLBACK TO SAVEPOINT actor') }
}
const rows = <T>(r: T[] | { error: string }): T[] => { if (!Array.isArray(r)) throw Error(r.error); return r }
/** As `as`, but what the call writes stays (in the test's transaction). */
async function keep<T = any>(actor: Actor, sql: string, values: unknown[] = []): Promise<T[] | { error: string }> {
  await db.query('SAVEPOINT actor')
  try {
    await db.query("SELECT set_config('request.jwt.claims', $1, true)", [JSON.stringify({ sub: actor.user, role: 'authenticated', session_id: actor.session, app_metadata: {} })])
    await db.query('SET LOCAL ROLE authenticated')
    const r = (await db.query(sql, values)).rows as T[]
    await db.query('RESET ROLE'); await db.query('RELEASE SAVEPOINT actor')
    return r
  } catch (error) { await db.query('ROLLBACK TO SAVEPOINT actor'); return { error: (error as Error).message } }
}

/** a and b sit in the topic, w only in its group, x in neither; b has read the topic's first message and reacted to it. */
async function world(make: () => Promise<Actor>) {
  const [a, b, w, x] = [await make(), await make(), await make(), await make()]
  const g = randomUUID(), t = randomUUID(), source = randomUUID(), msg = randomUUID(), whisper = randomUUID()
  await db.query("INSERT INTO chat.chats(id,kind,name,creator_user_id) VALUES ($1,'group','topic reads',$2)", [g, a.user])
  await db.query("INSERT INTO chat.chat_members(chat_id,user_id,role) SELECT $1,u,CASE WHEN u=$3 THEN 'owner' ELSE 'member' END FROM unnest($2::text[]) u", [g, [a.user, b.user, w.user], a.user])
  await db.query("INSERT INTO chat.messages(id,chat_id,sender_user_id,content) VALUES ($1,$2,$3,'source')", [source, g, a.user])
  await db.query("INSERT INTO chat.chats(id,kind,name,creator_user_id,source_chat_id,source_message_id) VALUES ($1,'topic','t',$2,$3,$4)", [t, a.user, g, source])
  await db.query("INSERT INTO chat.chat_members(chat_id,user_id,role) SELECT $1,u,'member' FROM unnest($2::text[]) u", [t, [a.user, b.user]])
  await db.query("INSERT INTO chat.messages(id,chat_id,sender_user_id,content) VALUES ($1,$2,$3,'in the topic')", [msg, t, a.user])
  await db.query("INSERT INTO chat.messages(id,chat_id,sender_user_id,content,is_whisper,to_user_ids) VALUES ($1,$2,$3,'to b only',true,$4)", [whisper, t, a.user, [b.user]])
  await db.query('UPDATE chat.chat_members SET last_read_seq=1 WHERE chat_id=$1 AND user_id=$2', [t, b.user])
  await db.query("INSERT INTO chat.message_deliveries(message_id,device_id,status) SELECT id,'topic-reads-device','delivered' FROM unnest($1::text[]) id", [[msg, whisper]])
  await db.query("INSERT INTO chat.message_reactions(message_id,user_id,emoji) SELECT id,$2,'+1' FROM unnest($1::text[]) id", [[msg, whisper], b.user])
  await db.query("INSERT INTO chat.group_announcements(chat_id,author_id,content) VALUES ($1,$2,'notice')", [t, a.user])
  await db.query("INSERT INTO chat.group_tasks(id,chat_id,title) VALUES ($1,$2,'task')", [randomUUID(), t])
  await db.query("INSERT INTO chat.group_outputs(id,chat_id,name) VALUES ($1,$2,'output')", [randomUUID(), t])
  // A decision is recorded by its author (its vote-scope check reads the caller).
  await db.query("SELECT set_config('request.jwt.claims', $1, true)", [JSON.stringify({ sub: a.user, role: 'authenticated' })])
  await db.query("INSERT INTO chat.gugu_decision_events(chat_id,event_type,created_by_user_id) VALUES ($1,'group_stop',$2)", [t, a.user])
  await db.query("SELECT set_config('request.jwt.claims', '', true)")
  await db.query('SET CONSTRAINTS ALL IMMEDIATE')
  return { a, b, w, x, g, t, msg, whisper }
}

/** What a caller reads of the topic, each surface. */
async function reads(actor: Actor, at: Awaited<ReturnType<typeof world>>) {
  const open = await as<{ o: any }>(actor, 'SELECT chat.open_chat($1) AS o', [at.t])
  const since = await as(actor, 'SELECT chat.events_since($1, 0) AS e', [at.t])
  const changed = await as(actor, 'SELECT chat.changed_in($1, 0, 10, 0) AS c', [at.t])
  const members = await as<{ user_id: string; last_read_seq: string }>(actor, 'SELECT user_id, last_read_seq FROM chat.chat_members WHERE chat_id=$1 ORDER BY user_id', [at.t])
  const deliveries = await as<{ message_id: string }>(actor, 'SELECT message_id FROM chat.message_deliveries WHERE message_id = ANY($1)', [[at.msg, at.whisper]])
  const reactions = await as<{ message_id: string }>(actor, 'SELECT message_id FROM chat.message_reactions WHERE message_id = ANY($1)', [[at.msg, at.whisper]])
  const chat = await as<{ id: string }>(actor, 'SELECT id FROM chat.chats WHERE id=$1', [at.t])
  const content = await as<{ n: number[] }>(actor, `SELECT ARRAY[(SELECT count(*) FROM chat.group_announcements WHERE chat_id=$1),
    (SELECT count(*) FROM chat.group_tasks WHERE chat_id=$1), (SELECT count(*) FROM chat.group_outputs WHERE chat_id=$1),
    (SELECT count(*) FROM chat.gugu_decision_events WHERE chat_id=$1)]::int[] AS n`, [at.t])
  // Realtime admits a join when the joiner may read a private broadcast row of that topic (realtime.messages RLS).
  await db.query("INSERT INTO realtime.messages(topic,extension,event,payload,private) VALUES ($1,'broadcast','join-probe','{}',true)", [`chat:${at.t}`])
  const channel = await as(actor, "SELECT 1 FROM realtime.messages WHERE event='join-probe' AND topic=$1", [`chat:${at.t}`])
  return { open, since, changed, members, deliveries, reactions, chat, channel, content }
}

for (const kind of ['personal'] as const) {
  describe(`${kind} accounts`, () => {
    const make = async () => () => personal()

    it('a source group member without a topic seat reads the topic as its members do', async () => {
      const at = await world(await make())
      const seen = await reads(at.w, at), member = await reads(at.b, at)
      const order = (r: any[]) => [...r].sort((p, q) => String(p.user_id).localeCompare(String(q.user_id)))
      // open_chat answers with every member's read position, as it answers a topic member.
      expect(order(rows(seen.open)[0]!.o.reads)).toEqual(order(rows(member.open)[0]!.o.reads))
      expect(order(rows(seen.open)[0]!.o.reads).map((r: any) => r.last_read_seq).sort()).toEqual([0, 1])
      expect(rows(seen.since)).toHaveLength(1)
      expect(rows(seen.changed)).toHaveLength(1)
      expect(rows(seen.members).map(r => [r.user_id, Number(r.last_read_seq)])).toEqual(
        [[at.a.user, 0], [at.b.user, 1]].sort((p, q) => String(p[0]).localeCompare(String(q[0]))))
      // The deliveries and reactions of what it may see: the whisper to b is not its to see, so neither are they.
      expect(rows(seen.deliveries).map(r => r.message_id)).toEqual([at.msg])
      expect(rows(seen.reactions).map(r => r.message_id)).toEqual([at.msg])
      expect(rows(member.reactions).map(r => r.message_id).sort()).toEqual([at.msg, at.whisper].sort())
      expect(rows(seen.chat)).toHaveLength(1)
      expect(rows(seen.channel)).toHaveLength(1)
      // Announcements, tasks, outputs, decisions.
      expect(rows(seen.content)[0]!.n).toEqual([1, 1, 1, 1])
    })

    it('whoever is not in the source group is refused every one of them', async () => {
      const at = await world(await make())
      const seen = await reads(at.x, at)
      for (const call of [seen.open, seen.since, seen.changed]) expect(call).toEqual({ error: 'not a member of this conversation' })
      for (const read of [seen.members, seen.deliveries, seen.reactions, seen.chat, seen.channel]) expect(rows(read)).toEqual([])
      expect(rows(seen.content)[0]!.n).toEqual([0, 0, 0, 0])
    })
  })
}

describe('a reader without a topic seat marking it read', () => {
  it('main and thread reads and mark_read are refused (P0001) before anything is written; after speaking, reads record', async () => {
    const at = await world(() => personal())
    const main = `main:${at.t}`, thread = `thread:${at.t}:${at.msg}`
    const trace = async () => (await db.query<{ n: string }>(`SELECT
      (SELECT count(*) FROM chat.chat_members WHERE chat_id=$1 AND user_id=$2) + (SELECT count(*) FROM chat.chat_member_stream_read_state WHERE chat_id=$1 AND user_id=$2)
      + (SELECT count(*) FROM chat.account_revisions WHERE user_id=$2) + (SELECT count(*) FROM realtime.messages WHERE topic LIKE '%' || $1 || '%' OR topic LIKE '%' || $2 || '%') AS n`,
      [at.t, at.w.user])).rows[0]!.n
    const refused = async (sql: string, values: unknown[]) => {
      await db.query('SAVEPOINT refused')
      try {
        await db.query("SELECT set_config('request.jwt.claims', $1, true)", [JSON.stringify({ sub: at.w.user, role: 'authenticated' })])
        await db.query('SET LOCAL ROLE authenticated')
        await db.query(sql, values)
        return null
      } catch (error) { const e = error as { code?: string; message?: string }; return { code: e.code, message: e.message } }
      finally { await db.query('RELEASE SAVEPOINT refused').catch(() => db.query('ROLLBACK TO SAVEPOINT refused')); await db.query('RESET ROLE') }
    }
    const before = await trace()
    // The seat check (can_act_as) comes first: the thread read never reaches its read-state insert.
    for (const [sql, values] of [['SELECT * FROM chat.mark_stream_read($1,$2,2)', [at.t, main]], ['SELECT * FROM chat.mark_stream_read($1,$2,2,$3)', [at.t, thread, at.msg]],
      ['SELECT * FROM chat.mark_read($1,2)', [at.t]]] as const)
      expect(await refused(sql, [...values])).toMatchObject({ code: 'P0001', message: expect.stringMatching(/^not authorized to mark/) })
    await db.query('SET CONSTRAINTS ALL IMMEDIATE')
    expect(await trace()).toBe(before)
    // w speaks in the topic and so takes a seat; its reads record from then on.
    await db.query("INSERT INTO chat.messages(id,chat_id,sender_user_id,content) VALUES ($1,$2,$3,'joining')", [randomUUID(), at.t, at.w.user])
    expect(rows(await keep<any>(at.w, 'SELECT * FROM chat.mark_stream_read($1,$2,3)', [at.t, main]))[0]).toMatchObject({ stream_id: main, last_read_seq: '3', is_marked_unread: false })
  })
})
