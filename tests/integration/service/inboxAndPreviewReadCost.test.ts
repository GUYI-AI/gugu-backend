// Read cost of the agent inbox pull, messages_view and the messages row policy — against a real database,
// with structural assertions (function call counts in this transaction, grants, definitions), never wall-clock.
//
//   · pull_agent_inbox_v2 checks the reply preview only for the rows it returns, however long the backlog.
//   · messages_view evaluates the reply preview only for returned rows whose reply columns are read; a query
//     that does not read them never calls it, even when it sorts the whole chat.
//   · The row policy no longer runs chat.is_member once per message for a member.
//
// Loopback PostgreSQL via GUGU_INTEGRATION_DATABASE_URL; every case runs in BEGIN … ROLLBACK.
// The distinct-target regression temporarily restores the budget view as a negative control in this disposable DB only.
import { createRequire } from 'node:module'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

interface Client {
  connect(): Promise<void>
  end(): Promise<void>
  query<T = Record<string, unknown>>(sql: string, values?: unknown[]): Promise<{ rows: T[] }>
}
const { Client: PgClient } = createRequire(import.meta.url)('pg') as { Client: new (config: { connectionString: string }) => Client }
let db: Client

const id = (n: number) => `7e5d0000-7e5d-4000-8000-${String(n).padStart(12, '0')}`
const OWNER = id(1), ALICE = id(2), PEER = id(3), LATE = id(4), OUTSIDER = id(5), AGENT = id(6)
const GROUP = id(11)
/** Another group in which LATE and OUTSIDER are members: OUTSIDER's membership elsewhere must not leak into GROUP. */
const ELSEWHERE = id(12)
const EARLY = id(21), TARGET = id(22), WAKE = id(23), WHISPER_TO_AGENT = id(24), WHISPER_TO_PEER = id(25), DELETED = id(26)
/** Woken rows whose reply preview is NULL: the target was deleted; a system line with no sender. */
const WAKE_GONE_TARGET = id(27), WAKE_SYSTEM = id(28)
const PULLED = [WAKE, WHISPER_TO_AGENT, WAKE_GONE_TARGET, WAKE_SYSTEM]
const BACKLOG = 40
const backlogId = (i: number) => id(100 + i)

const FN = {
  canRead: 'chat.can_read_message(text,text)',
  previewFor: 'chat.message_reply_preview_for(text,text)',
  isMember: 'chat.is_member(text)',
  ownChats: 'chat.caller_member_chats_without_floor()',
} as const
type Counted = keyof typeof FN

beforeAll(async () => {
  const connectionString = process.env.GUGU_INTEGRATION_DATABASE_URL ?? ''
  const url = new URL(connectionString)
  if (!['postgres:', 'postgresql:'].includes(url.protocol) || !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)) {
    throw new Error('inboxAndPreviewReadCost requires loopback PostgreSQL')
  }
  db = new PgClient({ connectionString })
  await db.connect()
  await db.query("SET statement_timeout = '20s'")
})
afterAll(async () => { await db?.end() })

async function rollback(body: () => Promise<void>): Promise<void> {
  await db.query('BEGIN')
  try {
    await db.query(`SET LOCAL track_functions = 'all'`)
    await body()
  } finally {
    await db.query('ROLLBACK')
  }
}
/** Runs as `viewer` with the caller's claims; `role` authenticated applies row policies, postgres does not. */
async function as<T>(viewer: string, sql: string, values: unknown[] = [], role: 'authenticated' | 'postgres' = 'authenticated'): Promise<T[]> {
  await db.query(`SELECT set_config('request.jwt.claims', $1, true), set_config('role', $2, true)`,
    [JSON.stringify({ sub: viewer, role: 'authenticated' }), role])
  try {
    return (await db.query<T>(sql, values)).rows
  } finally {
    await db.query(`SELECT set_config('role', 'postgres', true)`)
  }
}
async function calls(): Promise<Record<Counted, number>> {
  const { rows } = await db.query<{ key: Counted; n: string }>(
    `SELECT key, COALESCE(pg_stat_get_xact_function_calls(sig::regprocedure), 0)::text AS n FROM jsonb_each_text($1::jsonb) AS f(key, sig)`,
    [JSON.stringify(FN)])
  return Object.fromEntries(rows.map((r) => [r.key, Number(r.n)])) as Record<Counted, number>
}
async function delta<T>(body: () => Promise<T>): Promise<[T, Record<Counted, number>]> {
  const before = await calls()
  const result = await body()
  const after = await calls()
  return [result, Object.fromEntries((Object.keys(FN) as Counted[]).map((k) => [k, after[k] - before[k]])) as Record<Counted, number>]
}

/**
 * One group: owner (creator), Alice, a peer, a late joiner, the owner's passive agent.
 * Alice wrote two targets. The peer then sent BACKLOG replies to Alice that do not wake
 * the agent; the owner sent one reply that names the agent. Two whispers, one deleted line, a topic with a line.
 */
async function seed(): Promise<{ topic: string }> {
  for (const [user, name] of [[OWNER, 'owner'], [ALICE, 'Alice'], [PEER, 'Peer'], [LATE, 'Late'], [OUTSIDER, 'Outsider']] as const) {
    await db.query(`INSERT INTO identity.users (id, type, display_name) VALUES ($1,'human',$2)`, [user, name])
  }
  await db.query(`INSERT INTO identity.gugu_devices (device_id, user_id, label, hostname, platform) VALUES ('dev-7e5d',$1,'t','t','darwin')`, [OWNER])
  await db.query(`INSERT INTO identity.users (id, type, display_name, owner_user_id, device_id) VALUES ($1,'agent','Agent',$2,'dev-7e5d')`, [AGENT, OWNER])
  await db.query(`INSERT INTO chat.chats (id, kind, name, creator_user_id) VALUES ($1,'group','group',$2)`, [GROUP, OWNER])
  for (const user of [OWNER, ALICE, PEER, LATE, AGENT]) {
    await db.query(`INSERT INTO chat.chat_members (chat_id, user_id, role, listen_mode) VALUES ($1,$2,$3,$4)`,
      [GROUP, user, user === OWNER ? 'owner' : 'member', user === AGENT ? 'passive' : 'active'])
  }
  await db.query(`INSERT INTO chat.chats (id, kind, name, creator_user_id) VALUES ($1,'group','elsewhere',$2)`, [ELSEWHERE, LATE])
  for (const user of [LATE, OUTSIDER]) {
    await db.query(`INSERT INTO chat.chat_members (chat_id, user_id, role) VALUES ($1,$2,$3)`, [ELSEWHERE, user, user === LATE ? 'owner' : 'member'])
  }
  const post = (msg: string, sender: string, minutesAgo: number, extra: { to?: string[]; whisper?: boolean; replyTo?: string } = {}) =>
    db.query(`INSERT INTO chat.messages (id, chat_id, sender_user_id, content, content_type, to_user_ids, is_whisper, reply_to_message_id, created_at)
              VALUES ($1,$2,$3,$4,'text',$5,$6,$7, now() - make_interval(mins => $8))`,
    [msg, GROUP, sender, `line ${msg.slice(-3)}`, extra.to ?? null, !!extra.whisper, extra.replyTo ?? null, minutesAgo])
  await post(EARLY, ALICE, 180)
  await post(TARGET, ALICE, 120)
  for (let i = 0; i < BACKLOG; i++) await post(backlogId(i), PEER, 100 - i, { to: [ALICE], replyTo: i % 2 ? TARGET : EARLY })
  await post(WAKE, OWNER, 50, { to: [AGENT], replyTo: TARGET })
  await post(WHISPER_TO_AGENT, ALICE, 40, { to: [AGENT], whisper: true, replyTo: TARGET })
  await post(WHISPER_TO_PEER, OWNER, 30, { to: [PEER], whisper: true })
  await post(DELETED, ALICE, 20)
  await db.query('UPDATE chat.messages SET deleted_at = now() WHERE id = $1', [DELETED])
  await post(WAKE_GONE_TARGET, OWNER, 10, { to: [AGENT], replyTo: DELETED })
  await db.query(`INSERT INTO chat.messages (id, chat_id, sender_user_id, content, content_type, to_user_ids, created_at)
                  VALUES ($1,$2,NULL,'notice','system',$3, now() - interval '5 minutes')`, [WAKE_SYSTEM, GROUP, [AGENT]])
  const topic = (await as<{ chat_id: string }>(OWNER, 'SELECT chat_id FROM chat.create_topic($1,$2,$3,NULL,NULL)', [GROUP, TARGET, 'topic']))[0]!.chat_id
  await db.query(`INSERT INTO chat.messages (id, chat_id, sender_user_id, content, content_type, reply_to_message_id) VALUES ($1,$2,$3,'in topic','text',$4)`,
    [id(31), topic, ALICE, TARGET])
  await db.query('ANALYZE chat.messages; ANALYZE chat.chat_members; ANALYZE chat.message_agent_wakes')
  return { topic }
}
const VIEWERS = [OWNER, ALICE, PEER, LATE, OUTSIDER]

describe('inbox pull, messages_view and message row policy: cost bounded by returned rows', () => {
  it('chat-list preview work is bounded by returned rows and the optional preview RPC avoids replies', async () => rollback(async () => {
    await seed()
    const preview = `SELECT v.id, v.reply_to_message_id, chat.preview(v) AS preview FROM chat.messages_view v
                      WHERE v.chat_id = ANY($1) AND v.is_whisper = false ORDER BY v.seq DESC LIMIT 4`
    const [rows, cost] = await delta(() => as<{ id: string; reply_to_message_id: string | null }>(ALICE, preview, [[GROUP]]))
    expect(rows).toHaveLength(4)
    const replyRows = rows.filter((r) => r.reply_to_message_id).length
    expect(replyRows).toBeGreaterThan(0) // the counter is live: returned reply rows do pay
    // The restored target-list form reads three reply columns only for returned reply rows.
    expect(cost.previewFor).toBe(3 * replyRows)

    const [latest, listCost] = await delta(() => as<{ id: string }>(ALICE,
      'SELECT * FROM chat.list_chat_previews($1)', [[GROUP]]))
    expect(latest.map(row => row.id)).toEqual([rows[0]!.id])
    expect(listCost.previewFor).toBe(0)

    const [, unread] = await delta(() => as(ALICE,
      'SELECT v.id, v.seq FROM chat.messages_view v WHERE v.chat_id = ANY($1) ORDER BY v.seq DESC LIMIT 4', [[GROUP]]))
    expect(unread.previewFor).toBe(0)
  }))

  it('a member is checked against one set per query, not chat.is_member per row', async () => rollback(async () => {
    await seed()
    const [rows, cost] = await delta(() => as<{ n: string }>(ALICE, 'SELECT count(*)::text AS n FROM chat.messages WHERE chat_id = $1', [GROUP]))
    expect(Number(rows[0]!.n)).toBeGreaterThan(BACKLOG)
    expect(cost.isMember).toBe(0)
    expect(cost.ownChats).toBe(1)
    // Positive control: reading chat_members as the caller still runs its row policy.
    const [, members] = await delta(() => as(ALICE, 'SELECT user_id FROM chat.chat_members WHERE chat_id = $1', [GROUP]))
    expect(members.isMember).toBeGreaterThan(0)
  }))

  it('pull_agent_inbox_v2 checks reply readability only for the rows it returns, not for the backlog', async () => rollback(async () => {
    await seed()
    const pull = () => delta(() => as<{ id: string }>(OWNER, 'SELECT id FROM identity.pull_agent_inbox_v2($1)', [AGENT]))
    const [rows, cost] = await pull()
    expect(rows.map((r) => r.id)).toEqual(PULLED)
    expect(cost.canRead).toBeGreaterThan(0) // the counter is live: both returned rows are replies
    // Triple the backlog: more replies after the agent's read cursor that do not wake it. Same page, same cost.
    for (let i = BACKLOG; i < 3 * BACKLOG; i++) {
      await db.query(`INSERT INTO chat.messages (id, chat_id, sender_user_id, content, content_type, to_user_ids, reply_to_message_id)
                      VALUES ($1,$2,$3,'more','text',$4,$5)`, [backlogId(i), GROUP, PEER, [ALICE], TARGET])
    }
    const [again, more] = await pull()
    expect(again.map((r) => r.id)).toEqual(PULLED)
    expect(more.canRead).toBe(cost.canRead)
  }))

  it('keeps grants, the invoker view and its column list', async () => rollback(async () => {
    const can = async (role: string, fn: string) => (await db.query<{ ok: boolean }>(
      'SELECT has_function_privilege($1, $2::regprocedure, \'EXECUTE\') AS ok', [role, fn])).rows[0]!.ok
    const pull = 'identity.pull_agent_inbox_v2(text,text,bigint,integer,jsonb,bigint,boolean)'
    expect([await can('authenticated', pull), await can('service_role', pull), await can('anon', pull)]).toEqual([true, true, false])
    // Row policies run with the caller's privileges, so the policy helper is executable by authenticated only.
    expect([await can('authenticated', FN.ownChats), await can('anon', FN.ownChats)]).toEqual([true, false])
    const view = await db.query<{ options: string[]; select: boolean; anon: boolean; columns: string[] }>(
      `SELECT c.reloptions AS options, has_table_privilege('authenticated', c.oid, 'SELECT') AS select,
              has_table_privilege('anon', c.oid, 'SELECT') AS anon,
              ARRAY(SELECT attname::text FROM pg_attribute WHERE attrelid = c.oid AND attnum > 0 AND NOT attisdropped ORDER BY attnum) AS columns
         FROM pg_class c WHERE c.oid = 'chat.messages_view'::regclass`)
    expect(view.rows[0]).toEqual({
      options: ['security_invoker=true'], select: true, anon: false,
      columns: ['id', 'chat_id', 'sender_user_id', 'to_user_ids', 'sender_name', 'sender_avatar', 'seq', 'content', 'content_type',
        'reply_to_message_id', 'reply_to_sender_user_id', 'reply_to_sender_name', 'reply_to_content', 'deleted_at', 'deleted_for_user_ids',
        'retracted_at', 'created_at', 'forwarded_from_message_id', 'thread_root_id', 'edited_at', 'is_whisper', 'is_thread_root',
        'client_message_id', 'is_imported_history_root', 'via_app', 'file_item_id', 'file_version', 'sent_by_agent', 'agent_sender', 'file_blob_id',
        'file_metadata', 'send_group_id', 'send_group_size', 'annotations', 'via_webhook', 'via_webhook_name', 'ev', 'is_sticker', 'ai_generated'],
    })
  }))
})
