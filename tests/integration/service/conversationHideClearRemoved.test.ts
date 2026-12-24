import { randomUUID } from 'node:crypto'
import pg from 'pg'
import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from 'vitest'

// Conversations are no longer hidden, un-hidden or cleared on the server (20261203130000): no stored state,
// no history floor beyond membership. Released clients still read the two personal columns of the memberships read.
// The rollback runs its ALTER POLICY on chat.messages: this file is in the serial group of scripts/test-integration.mjs.
let db: pg.Client
let owner: string, late: string, room: string, early: string, later: string
const RPCS = ['chat.hide_my_conversation(text,uuid)', 'chat.undo_my_conversation_hide(text,uuid,uuid)',
  'chat.delete_my_conversation(text,uuid)', 'chat.delete_my_dm_conversation(text)']

beforeAll(async () => {
  const url = new URL(process.env.GUGU_INTEGRATION_DATABASE_URL ?? '')
  if (!['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)) throw Error('Requires disposable loopback database')
  db = new pg.Client({ connectionString: url.href })
  await db.connect()
})
afterAll(async () => { await db?.end() })
beforeEach(async () => {
  await db.query('BEGIN')
  ;[owner, late, room, early, later] = Array.from({ length: 5 }, randomUUID)
  for (const id of [owner, late]) await db.query('INSERT INTO auth.users(id,email) VALUES($1,$2)', [id, id + '@hide-clear-removed.invalid'])
  await db.query("INSERT INTO chat.chats(id,kind,name,creator_user_id) VALUES($1,'group','Removed hiding',$2)", [room, owner])
  await db.query("INSERT INTO chat.chat_members(chat_id,user_id,role) VALUES($1,$2,'owner')", [room, owner])
  await db.query("INSERT INTO chat.messages(id,chat_id,sender_user_id,content,created_at) VALUES($1,$2,$3,'before the join',now()-interval '2 hours')", [early, room, owner])
  await db.query("INSERT INTO chat.chat_members(chat_id,user_id,role) VALUES($1,$2,'member')", [room, late])
  await db.query("INSERT INTO chat.messages(id,chat_id,sender_user_id,content) VALUES($1,$2,$3,'after the join')", [later, room, owner])
})
afterEach(async () => { await db.query('ROLLBACK') })

async function as<T extends pg.QueryResultRow>(user: string, sql: string, values: unknown[] = []): Promise<T[]> {
  await db.query("SELECT set_config('request.jwt.claims',$1,true)", [JSON.stringify({ sub: user, role: 'authenticated' })])
  await db.query('SET LOCAL ROLE authenticated')
  try { return (await db.query<T>(sql, values)).rows } finally { await db.query('RESET ROLE') }
}

it('has no operation ledger or stored hidden/cleared state; the released RPCs only ask the person to upgrade', async () => {
  expect((await db.query(`SELECT to_regclass(t) AS t FROM unnest(ARRAY['chat.conversation_hide_operations',
    'chat.conversation_unhide_operations','chat.conversation_clear_operations']) t`)).rows).toEqual([{ t: null }, { t: null }, { t: null }])
  expect((await db.query(`SELECT attname FROM pg_attribute WHERE attrelid='chat.conversation_list_state'::regclass
    AND attnum>0 AND NOT attisdropped ORDER BY attnum`)).rows.map(r => r.attname)).toEqual(['chat_id', 'user_id', 'view_v'])
  // 20261204150000: the four RPCs 0.3.15 and older call, each one sentence the client shows as its toast description.
  const calls = [['hide_my_conversation($1,$2)', [room, randomUUID()]], ['undo_my_conversation_hide($1,$2,$3)', [room, randomUUID(), randomUUID()]],
    ['delete_my_conversation($1,$2)', [room, randomUUID()]], ['delete_my_dm_conversation($1)', [room]]] as const
  for (const [call, values] of calls) {
    // The failed call aborts to the savepoint, which also undoes the role it set.
    await db.query('SAVEPOINT legacy_call')
    await db.query("SELECT set_config('request.jwt.claims',$1,true)", [JSON.stringify({ sub: late, role: 'authenticated' })])
    await db.query('SET LOCAL ROLE authenticated')
    const failed = await db.query(`SELECT chat.${call}`, [...values]).then(() => null, (error: { code?: string; message?: string }) => error)
    await db.query('ROLLBACK TO SAVEPOINT legacy_call')
    expect(failed).toMatchObject({ code: '0A000', message: '此版本已不支持这个操作，请升级到最新版' })
  }
  expect((await db.query(`SELECT s AS fn, has_function_privilege('anon', s::regprocedure, 'EXECUTE') AS anon
    FROM unnest($1::text[]) s`, [RPCS])).rows).toEqual(RPCS.map(fn => ({ fn, anon: false })))
})

it('a late joiner reads the whole history; the memberships read keeps the released personal columns, always null', async () => {
  expect((await as<{ id: string }>(late, 'SELECT id FROM chat.messages WHERE chat_id=$1 ORDER BY seq', [room])).map(r => r.id)).toEqual([early, later])
  const [own] = await as<{ value: Record<string, unknown> }>(late,
    'SELECT to_jsonb(m) AS value FROM chat.list_conversation_memberships($1) m WHERE m.user_id=$2', [[room], late])
  expect(own!.value).toMatchObject({ chat_id: room, conversation_hidden_at: null, conversation_cleared_at: null })
  expect(Object.keys(own!.value)).toEqual(expect.arrayContaining(['conversation_hidden_at', 'conversation_cleared_at']))
})
