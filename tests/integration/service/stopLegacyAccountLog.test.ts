import { randomUUID } from 'node:crypto'
import pg from 'pg'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'

/**
 * 20261214022700: message events (message_created, member_read_changed, delivery_changed, message_deleted,
 * reaction_changed, and a topic's message telling its source group chat_changed) write no account-log rows; the
 * conversation channels carry them. Account events that stay are still written, for people only. Each test runs in a
 * transaction that is rolled back; this file runs in the serial group (the rollback drops and creates triggers).
 */
let db: pg.Client
beforeAll(async () => {
  const url = new URL(process.env.GUGU_INTEGRATION_DATABASE_URL ?? '')
  if (!['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) throw Error('stopLegacyAccountLog requires disposable loopback PostgreSQL')
  db = new pg.Client({ connectionString: url.href }); await db.connect()
})
beforeEach(async () => { await db.query('BEGIN'); await db.query("SET LOCAL statement_timeout='20s'") })
afterEach(async () => { await db.query('ROLLBACK') })
afterAll(async () => { await db?.end() })

const STOPPED = ['message_created', 'member_read_changed', 'delivery_changed', 'message_deleted', 'reaction_changed']

async function world(client: pg.Client = db) {
  const [owner, peer] = [randomUUID(), randomUUID()], agent = randomUUID(), device = `legacy-log-${randomUUID()}`
  await client.query("INSERT INTO auth.users(id,email) SELECT id::uuid, id || '@legacy-log.invalid' FROM unnest($1::text[]) id", [[owner, peer]])
  await client.query("INSERT INTO identity.users(id,type,display_name) SELECT id,'human','legacy log' FROM unnest($1::text[]) id ON CONFLICT (id) DO NOTHING", [[owner, peer]])
  await client.query("INSERT INTO identity.gugu_devices(device_id,user_id,label,hostname,platform) VALUES ($1,$2::uuid,'t','t','linux')", [device, owner])
  await client.query("INSERT INTO identity.users(id,type,display_name,owner_user_id,device_id) VALUES ($1,'agent','legacy log agent',$2,$3)", [agent, owner, device])
  const g = randomUUID(), source = randomUUID(), topic = randomUUID()
  await client.query("INSERT INTO chat.chats(id,kind,name,creator_user_id) VALUES ($1,'group','legacy log',$2)", [g, owner])
  await client.query("INSERT INTO chat.chat_members(chat_id,user_id,role) SELECT $1,u,CASE WHEN u=$2 THEN 'owner' ELSE 'member' END FROM unnest($3::text[]) u", [g, owner, [owner, peer, agent]])
  await client.query("INSERT INTO chat.messages(id,chat_id,sender_user_id,content) VALUES ($1,$2,$3,'source')", [source, g, owner])
  await client.query("INSERT INTO chat.chats(id,kind,name,creator_user_id,source_chat_id,source_message_id) VALUES ($1,'topic','t',$2,$3,$4)", [topic, owner, g, source])
  await client.query("INSERT INTO chat.chat_members(chat_id,user_id,role) SELECT $1,u,'member' FROM unnest($2::text[]) u", [topic, [owner, peer]])
  if (client === db) await client.query('SET CONSTRAINTS ALL IMMEDIATE')
  return { owner, peer, agent, g, topic }
}
// Revisions are numbered per person: a mark is each person's head.
const mark = async () => (await db.query<{ user_id: string; head: string }>(
  'SELECT user_id, max(revision)::text AS head FROM chat.account_revisions GROUP BY user_id')).rows.reduce(
  (heads, row) => heads.set(row.user_id, Number(row.head)), new Map<string, number>())
const since = async (from: Map<string, number>, users: string[]) => (await db.query<{ user_id: string; event: string; chat: string | null; revision: string }>(
  "SELECT user_id, event, resource_key->>'chat_id' AS chat, revision::text FROM chat.account_revisions WHERE user_id = ANY($1::text[]) ORDER BY user_id, event",
  [users])).rows.filter(r => Number(r.revision) > (from.get(r.user_id) ?? 0)).map(({ revision: _r, ...rest }) => rest)

describe('message events write no account-log rows', () => {
  it('a send, a topic message, a read, a delivery, a reaction, a block and deletions write none, for anyone', async () => {
    const w = await world(), everyone = [w.owner, w.peer, w.agent]
    const from = await mark()
    const m = randomUUID(), t = randomUUID()
    await db.query("INSERT INTO chat.messages(id,chat_id,sender_user_id,content) VALUES ($1,$2,$3,'hello')", [m, w.g, w.owner])
    await db.query("INSERT INTO chat.messages(id,chat_id,sender_user_id,content) VALUES ($1,$2,$3,'in the topic')", [t, w.topic, w.owner])
    await db.query('UPDATE chat.chat_members SET last_read_seq=2 WHERE chat_id=$1 AND user_id=$2', [w.g, w.peer])
    await db.query("INSERT INTO chat.message_deliveries(message_id,device_id,status) VALUES ($1,$2,'delivered')", [m, `gugu-agent:${w.agent}`])
    await db.query("UPDATE chat.message_deliveries SET status='read' WHERE message_id=$1", [m])
    await db.query("INSERT INTO chat.message_reactions(message_id,user_id,emoji) VALUES ($1,$2,'+1')", [m, w.peer])
    await db.query('INSERT INTO chat.message_agent_delivery_blocks(message_id,agent_user_id) VALUES ($1,$2)', [m, w.agent])
    await db.query("SELECT set_config('request.jwt.claims',$1,true)", [JSON.stringify({ sub: w.peer, role: 'authenticated' })])
    await db.query('SELECT * FROM chat.delete_message($1)', [m])
    await db.query('SELECT chat.clear_messages_for_me($1)', [w.topic])
    await db.query("SELECT set_config('request.jwt.claims','',true)")
    await db.query('UPDATE chat.messages SET deleted_at=now() WHERE id=$1', [t])
    await db.query('SET CONSTRAINTS ALL IMMEDIATE')
    expect(await since(from, everyone)).toEqual([])
    // The conversation row still moves with the message (the channel's list row reads it).
    expect((await db.query('SELECT last_message_preview FROM chat.chats WHERE id=$1', [w.g])).rows[0]!.last_message_preview).toBe('hello')
  })

  it('the stopped events are refused, not dropped silently', async () => {
    const w = await world()
    for (const event of STOPPED) {
      await db.query('SAVEPOINT refused')
      await expect(db.query("SELECT chat.publish_user_revision($1,$2,'{}',false)", [w.owner, event])).rejects.toThrow(`unsupported account revision event ${event}`)
      await db.query('ROLLBACK TO SAVEPOINT refused')
    }
  })
})

describe('account events that stay are still written, to people only', () => {
  it('a rename sends chat_changed and chat_meta_changed to every human member and to no agent', async () => {
    const w = await world()
    const from = await mark()
    await db.query("UPDATE chat.chats SET name='renamed' WHERE id=$1", [w.g])
    await db.query('SET CONSTRAINTS ALL IMMEDIATE')
    expect(await since(from, [w.owner, w.peer, w.agent])).toEqual([w.owner, w.peer].sort().flatMap(user_id =>
      ['chat_changed', 'chat_meta_changed'].map(event => ({ user_id, event, chat: w.g }))))
  })

  it('a member event exit sends message_file_changed to the human members only', async () => {
    const w = await world()
    const from = await mark()
    await db.query("SELECT chat.broadcast_to_chat_member_user_events($1,'message_file_changed',jsonb_build_object('message',jsonb_build_object('id',$2::text)))", [w.g, randomUUID()])
    await db.query('SET CONSTRAINTS ALL IMMEDIATE')
    expect(await since(from, [w.owner, w.peer, w.agent])).toEqual(
      [w.owner, w.peer].sort().map(user_id => ({ user_id, event: 'message_file_changed', chat: w.g })))
  })

  async function cleanCommitted(reader: pg.Client, w: Awaited<ReturnType<typeof world>>) {
    await reader.end()
    await db.query('ROLLBACK')
    await db.query('DELETE FROM chat.chats WHERE id = ANY($1::text[])', [[w.topic, w.g]])
    await db.query('DELETE FROM identity.users WHERE id=$1', [w.agent])
    await db.query('DELETE FROM identity.gugu_devices WHERE user_id=$1::uuid', [w.owner])
    await db.query('DELETE FROM auth.users WHERE id = ANY($1::uuid[])', [[w.owner, w.peer]])
  }

  // Only people can receive a personal call. Keep their first-call race below
  // as a counterexample, even when the read alone publishes no revision.
  for (const where of ['group', 'topic'] as const) for (const first of ['read', 'send'] as const) {
    it(`an agent advances independently of a ${where} send (${first} first), including commit`, async () => {
      const w = await world()
      const chat = where === 'group' ? w.g : w.topic
      if (where === 'topic') {
        await db.query("INSERT INTO chat.chat_members(chat_id,user_id,role) VALUES ($1,$2,'member')", [chat, w.agent])
      }
      const send = (c: pg.Client) => c.query(
        "INSERT INTO chat.messages(id,chat_id,sender_user_id,content,to_user_ids) VALUES ($1,$2,$3,'call',$4) RETURNING seq::int",
        [randomUUID(), chat, w.owner, [w.agent]])
      const { rows: [prior] } = await send(db)
      await db.query('COMMIT')
      const reader = new pg.Client({ connectionString: process.env.GUGU_INTEGRATION_DATABASE_URL })
      await reader.connect()
      try {
        const beginRead = async () => {
          await reader.query("BEGIN; SET LOCAL lock_timeout = '2s'")
          await reader.query("SELECT set_config('request.jwt.claims',$1,true)", [JSON.stringify({ sub: w.owner, role: 'authenticated' })])
          await reader.query('SET LOCAL ROLE authenticated')
        }
        await db.query("BEGIN; SET LOCAL lock_timeout = '2s'")
        await beginRead()
        const advance = (seq = prior.seq) => reader.query(
          "SELECT * FROM chat.mark_stream_read($1, 'main:' || $1, $2, NULL, $3)", [chat, seq, w.agent])
        if (first === 'send') {
          await send(db)
          await advance()
          await reader.query('COMMIT')
          await db.query('COMMIT')
        } else {
          await advance()
          await send(db)
          await db.query('COMMIT')
          await reader.query('COMMIT')
        }
        const { rows: [seat] } = await db.query(
          'SELECT last_read_seq::int AS pos FROM chat.chat_members WHERE chat_id=$1 AND user_id=$2', [chat, w.agent])
        expect(seat.pos).toBe(prior.seq)
        const { rows: [read] } = await db.query(
          "SELECT count(*)::int AS n FROM realtime.messages WHERE topic=$1 AND event='read' AND payload->>'user_id'=$2 AND payload->>'last_read_seq'=$3",
          [`chat:${chat}`, w.agent, String(prior.seq)])
        expect(read.n).toBe(1)
        const { rows } = await db.query('SELECT user_id FROM chat_private.personal_list_calls WHERE chat_id=$1 AND user_id=$2', [chat, w.agent])
        expect(rows).toEqual([])

        // An equal mark or clearing a manual unread flag still takes the source line.
        if (first === 'send') {
          await beginRead()
          await reader.query('SELECT * FROM chat.mark_unread($1,$2)', [chat, w.agent])
          await reader.query('COMMIT')
        }
        await beginRead()
        await advance(first === 'read' ? prior.seq : prior.seq + 1)
        const result = await db.query("SELECT pg_try_advisory_xact_lock(hashtextextended('chat:line:' || $1, 0)) AS free", [w.g])
        expect(result.rows[0].free).toBe(false)
        await reader.query('ROLLBACK')
      } finally {
        await cleanCommitted(reader, w)
      }
    })
  }

  it('keeps a pending agent wait and its read atomic while the event head is held', async () => {
    const w = await world()
    const id = randomUUID()
    const { rows: [prior] } = await db.query(
      "INSERT INTO chat.messages(id,chat_id,sender_user_id,content,to_user_ids) VALUES ($1,$2,$3,'waiting',$4) RETURNING seq::int",
      [id, w.g, w.owner, [w.agent]])
    await db.query('SELECT chat_private.record_agent_wait($1,$2,$3)', [id, w.agent, w.owner])
    await db.query('COMMIT')
    const reader = new pg.Client({ connectionString: process.env.GUGU_INTEGRATION_DATABASE_URL })
    await reader.connect()
    const state = async () => (await db.query(`
      SELECT last_read_seq::int AS pos, e.ev,
             EXISTS (SELECT FROM chat.message_agent_waits WHERE agent_user_id=$1 AND message_id=$2) AS waiting
        FROM chat.chat_members m JOIN chat.message_events e USING (chat_id)
       WHERE m.user_id=$1 AND e.message_id=$2`, [w.agent, id])).rows[0]
    const advance = async () => {
      await reader.query('BEGIN')
      await reader.query("SELECT set_config('request.jwt.claims',$1,true)", [JSON.stringify({ sub: w.owner, role: 'authenticated' })])
      await reader.query("SET LOCAL ROLE authenticated; SET LOCAL lock_timeout = '500ms'")
      await reader.query("SELECT * FROM chat.mark_stream_read($1,'main:' || $1,$2,NULL,$3)", [w.g, prior.seq, w.agent])
    }
    try {
      const before = await state()
      expect(before.waiting).toBe(true)
      await db.query('BEGIN')
      await db.query('SELECT chat.lock_lines(ARRAY[$1])', [w.g])
      await db.query('SELECT 1 FROM chat.chat_event_heads WHERE chat_id=$1 FOR UPDATE', [w.g])
      await advance()
      // The seat update completes, but deleting a wait emits a message event at commit.
      await expect(reader.query('COMMIT')).rejects.toMatchObject({ code: '55P03' })
      await db.query('ROLLBACK')
      expect(await state()).toEqual(before)
      await advance()
      await reader.query('COMMIT')
      const after = await state()
      expect(after).toMatchObject({ pos: prior.seq, waiting: false })
      expect(BigInt(after.ev)).toBeGreaterThan(BigInt(before.ev))
    } finally {
      await cleanCommitted(reader, w)
    }
  })

  // A human read and the first call naming the reader, concurrently. Both take the conversation's line (an advisory lock), so
  // whichever comes second waits for the first to commit, and the reader's call ledger (chat_private.personal_list_calls)
  // ends at the reader's read position either way. A read that skipped the line left the ledger at 0 under a seat at 1,
  // and list_attention then refused (personal_list_calls_drift).
  /** Wait until `waiter` waits on an advisory lock that `holder` holds; fail if it does not within 5 s. */
  async function waitsOn(probe: pg.Client, waiter: number, holder: number) {
    for (let i = 0; i < 500; i++) {
      const { rows } = await probe.query(`SELECT 1 FROM pg_locks w JOIN pg_locks h ON h.locktype = 'advisory' AND h.granted AND h.pid = $2
          AND (h.database, h.classid, h.objid, h.objsubid) IS NOT DISTINCT FROM (w.database, w.classid, w.objid, w.objsubid)
        WHERE w.locktype = 'advisory' AND NOT w.granted AND w.pid = $1`, [waiter, holder])
      if (rows.length) return
      await new Promise(r => setTimeout(r, 10))
    }
    throw Error(`session ${waiter} never waited on an advisory lock held by ${holder}`)
  }
  for (const first of ['send', 'read'] as const) for (const [where, read] of [['group', 'mark_read'], ['group', 'mark_stream_read'], ['topic', 'mark_read'], ['topic', 'mark_stream_read']] as const) {
    it(`${first === 'send' ? 'a send naming the reader, then' : 'a read, then'} a ${read === 'mark_read' ? 'mark_read' : 'mark_stream_read'} ${first === 'send' ? 'waiting on its line' : 'holding the line the send waits on'}, in a ${where}: ledger, seat and both list reads agree`, async () => {
      const url = new URL(process.env.GUGU_INTEGRATION_DATABASE_URL ?? '').href
      const [setup, sender, reader] = [new pg.Client({ connectionString: url }), new pg.Client({ connectionString: url }), new pg.Client({ connectionString: url })]
      for (const c of [setup, sender, reader]) await c.connect()
      await setup.query('BEGIN')
      const w = await world(setup)
      const chat = where === 'group' ? w.g : w.topic
      for (const content of ['first', 'second'])
        await setup.query("INSERT INTO chat.messages(id,chat_id,sender_user_id,content) VALUES ($1,$2,$3,$4)", [randomUUID(), chat, w.owner, content])
      await setup.query('COMMIT')
      // The reader reads up to the second-to-last message: the last one stays unread (the group also holds the topic's
      // source message, so positions are read from the rows, not written down). The read must move the seat, or a read
      // that skipped the line would leave nothing to drift.
      const readTo = Number((await setup.query('SELECT max(seq) - 1 AS s FROM chat.messages WHERE chat_id=$1', [chat])).rows[0]!.s)
      const joinedAt = Number((await setup.query('SELECT last_read_seq AS s FROM chat.chat_members WHERE chat_id=$1 AND user_id=$2', [chat, w.peer])).rows[0]!.s)
      expect(readTo).toBeGreaterThan(joinedAt)
      const callId = randomUUID()
      const pid = async (c: pg.Client) => (await c.query<{ p: number }>('SELECT pg_backend_pid() AS p')).rows[0]!.p
      const [senderPid, readerPid] = [await pid(sender), await pid(reader)]
      const send = () => sender.query("INSERT INTO chat.messages(id,chat_id,sender_user_id,content,to_user_ids) VALUES ($1,$2,$3,'calls you',$4)", [callId, chat, w.owner, [w.peer]])
      const mark = () => read === 'mark_read' ? reader.query('SELECT * FROM chat.mark_read($1,$2)', [chat, readTo])
        : reader.query("SELECT * FROM chat.mark_stream_read($1,'main:' || $1,$2)", [chat, readTo])
      try {
        await sender.query('BEGIN'); await reader.query('BEGIN')
        await reader.query("SELECT set_config('request.jwt.claims',$1,true)", [JSON.stringify({ sub: w.peer, role: 'authenticated' })])
        await reader.query('SET LOCAL ROLE authenticated')
        if (first === 'send') {
          await send()
          const marked = mark(); await waitsOn(setup, readerPid, senderPid)
          await sender.query('COMMIT'); await marked; await reader.query('COMMIT')
        } else {
          await mark()
          const sent = send(); await waitsOn(setup, senderPid, readerPid)
          await reader.query('COMMIT'); await sent; await sender.query('COMMIT')
        }
        const firstUnread = (await setup.query<{ id: string; seq: number }>('SELECT id, seq::int FROM chat.messages WHERE chat_id=$1 AND seq > $2 ORDER BY seq LIMIT 1', [chat, readTo])).rows[0]!
        const call = (await setup.query<{ seq: number }>('SELECT seq::int FROM chat.messages WHERE id=$1', [callId])).rows[0]!
        const [seat] = (await setup.query('SELECT last_read_seq::int AS seq FROM chat.chat_members WHERE chat_id=$1 AND user_id=$2', [chat, w.peer])).rows
        const [ledger] = (await setup.query('SELECT read_seq::int AS read, calls::int, first_call_seq::int AS first FROM chat_private.personal_list_calls WHERE chat_id=$1 AND user_id=$2', [chat, w.peer])).rows
        expect([seat!.seq, ledger]).toEqual([readTo, { read: readTo, calls: 1, first: call.seq }])
        // Both list reads answer in full for the reader after the commits.
        await setup.query('BEGIN')
        await setup.query("SELECT set_config('request.jwt.claims',$1,true)", [JSON.stringify({ sub: w.peer, role: 'authenticated' })])
        await setup.query('SET LOCAL ROLE authenticated')
        const attention = (await setup.query(`SELECT chat_id, first_unread_id, first_unread_seq::int, calls::int, first_call_id, first_call_seq::int, last_read_seq::int
          FROM chat.list_attention(ARRAY[$1])`, [chat])).rows
        const byId = (await setup.query('SELECT chat.my_list(ARRAY[$1]) AS v', [chat])).rows[0]!.v
        const whole = (await setup.query('SELECT chat.my_list(NULL) AS v')).rows[0]!.v
        await setup.query('ROLLBACK')
        expect(attention).toEqual([{ chat_id: chat, first_unread_id: firstUnread.id, first_unread_seq: firstUnread.seq, calls: 1,
          first_call_id: callId, first_call_seq: call.seq, last_read_seq: readTo }])
        for (const list of [byId, whole]) {
          expect(list.complete).toBe(true)
          const row = list.rows.find((r: { id: string }) => r.id === chat)
          expect(Number(row.calls)).toBe(1)
          expect(JSON.stringify(row.first_call)).toContain(callId)
          expect(JSON.stringify(row.first_unread)).toContain(firstUnread.id)
        }
      } finally {
        for (const c of [sender, reader]) await c.end().catch(() => undefined)
        await setup.query('DELETE FROM chat.chats WHERE id = ANY($1::text[])', [[w.topic, w.g]])
        await setup.query('DELETE FROM identity.users WHERE id=$1', [w.agent])
        await setup.query('DELETE FROM identity.gugu_devices WHERE user_id=$1::uuid', [w.owner])
        await setup.query('DELETE FROM auth.users WHERE id = ANY($1::uuid[])', [[w.owner, w.peer]])
        await setup.end()
      }
    })
  }
})
