import { randomUUID } from 'node:crypto'
import pg from 'pg'
import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from 'vitest'

/** chat.open_chat takes the view the caller's rows were stored at; another view is answered from nothing (20261213170000). */
let db: pg.Client
beforeAll(async () => {
  const url = new URL(process.env.GUGU_INTEGRATION_DATABASE_URL ?? '')
  if (!['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)) throw new Error('openChatViewV requires disposable loopback PostgreSQL')
  db = new pg.Client({ connectionString: url.href })
  await db.connect()
})
beforeEach(async () => { await db.query('BEGIN'); await db.query("SET LOCAL statement_timeout='20s'") })
afterEach(async () => { await db.query('ROLLBACK') })
afterAll(async () => { await db?.end() })

async function person(): Promise<string> {
  const id = randomUUID()
  await db.query("INSERT INTO auth.users(id,email) VALUES ($1::uuid, $1 || '@view-v.invalid')", [id])
  await db.query("INSERT INTO identity.users(id,type,display_name) VALUES ($1,'human','viewer ' || left($1,4)) ON CONFLICT (id) DO NOTHING", [id])
  return id
}
async function send(chat: string, sender: string): Promise<string> {
  const id = randomUUID()
  await db.query("INSERT INTO chat.messages(id,chat_id,sender_user_id,content,content_type) VALUES ($1,$2,$3,'hello','text')", [id, chat, sender])
  return id
}
type Answer = { view_v: number; latest_seq: number; ev: number; latest: { id: string }[] | null; changed: { id: string }[] }
/** As the client asks: named arguments, the four-argument form when it knows its view. */
async function open(user: string, chat: string, tail: number, ranges: unknown[], view?: number | null): Promise<Answer> {
  await db.query("SELECT set_config('request.jwt.claims',$1,true)", [JSON.stringify({ sub: user, role: 'authenticated' })])
  await db.query('SET LOCAL ROLE authenticated')
  const v = view === undefined
    ? (await db.query('SELECT chat.open_chat(p_chat_id => $1, p_tail_seq => $2, p_ranges => $3::jsonb) v', [chat, tail, JSON.stringify(ranges)])).rows[0].v
    : (await db.query('SELECT chat.open_chat(p_chat_id => $1, p_tail_seq => $2, p_ranges => $3::jsonb, p_view_v => $4) v', [chat, tail, JSON.stringify(ranges), view])).rows[0].v
  await db.query('RESET ROLE')
  return v
}

it('answers a caller whose rows were stored at another view of mine as a first open, in the same request', async () => {
  const [me, other] = [await person(), await person()]
  const g = randomUUID()
  await db.query("INSERT INTO chat.chats(id,kind,name,creator_user_id) VALUES ($1,'group','view',$2)", [g, me])
  await db.query("INSERT INTO chat.chat_members(chat_id,user_id,role,listen_mode) SELECT $1,u,'member','passive' FROM unnest($2::text[]) u", [g, [me, other]])
  const [first, hidden, last] = [await send(g, other), await send(g, other), await send(g, other)]
  const stored = await open(me, g, 0, [])
  expect(stored.latest?.map(row => row.id)).toEqual([first, hidden, last])
  const ranges = [{ from_seq: 1, to_seq: stored.latest_seq, ev: stored.ev }]

  // Up to date at my view: nothing to answer.
  const same = await open(me, g, stored.latest_seq, ranges, stored.view_v)
  expect(same).toMatchObject({ view_v: stored.view_v, latest: null, changed: [] })

  // I hide a message for myself (another device): my view moves on.
  await db.query('UPDATE chat.messages SET deleted_for_user_ids=jsonb_build_array($2::text) WHERE id=$1', [hidden, me])
  const moved = await open(me, g, stored.latest_seq, ranges, stored.view_v)
  expect(moved.view_v).toBe(stored.view_v + 1)
  expect(moved.changed).toEqual([])
  expect(moved.latest?.map(row => row.id)).toEqual([first, last])

  // At my view now, or with no view given (released clients), the stored ranges are answered as before.
  expect(await open(me, g, stored.latest_seq, ranges, moved.view_v)).toMatchObject({ latest: null })
  expect(await open(me, g, stored.latest_seq, ranges, null)).toMatchObject({ view_v: moved.view_v, latest: null })
  expect(await open(me, g, stored.latest_seq, ranges)).toMatchObject({ view_v: moved.view_v, latest: null })
})

it('installs one open_chat, the four-argument form, executable by signed-in callers only', async () => {
  const { rows } = await db.query("SELECT p.oid::regprocedure::text AS fn, has_function_privilege('authenticated', p.oid, 'EXECUTE') AS signed, has_function_privilege('anon', p.oid, 'EXECUTE') AS anon FROM pg_proc p WHERE p.proname = 'open_chat' AND p.pronamespace = 'chat'::regnamespace")
  expect(rows).toEqual([{ fn: 'chat.open_chat(text,bigint,jsonb,bigint)', signed: true, anon: false }])
})

it('extends only a marked current tail, still delivering changes and resetting on a view change', async () => {
  const [me, other] = [await person(), await person()]
  const g = randomUUID()
  await db.query("INSERT INTO chat.chats(id,kind,name,creator_user_id) VALUES ($1,'group','extend',$2)", [g, me])
  await db.query("INSERT INTO chat.chat_members(chat_id,user_id,role) VALUES ($1,$2,'owner'),($1,$3,'member')", [g, me, other])
  const edit = await send(g, other), hide = await send(g, other), remove = await send(g, other)
  // The deferred triggers assign event numbers at commit. Flush each group of
  // writes before the next read, without changing trigger order for later writes.
  const publish = () => db.query('SET CONSTRAINTS ALL IMMEDIATE; SET CONSTRAINTS ALL DEFERRED')
  await publish()
  const old = await open(me, g, 0, [])
  const range = { from_seq: 1, to_seq: old.latest_seq, ev: old.ev }
  const extend = [{ ...range, extend_tail: true }]
  await db.query("UPDATE chat.messages SET content='updated', edited_at=now() WHERE id=$1", [edit])
  await db.query('UPDATE chat.messages SET deleted_at=now() WHERE id=$1', [remove])
  const added = await send(g, other)
  await publish()
  const read = (ranges: unknown[], view: number | null) => open(me, g, old.latest_seq, ranges, view)
  const delta = await read(extend, old.view_v)
  expect(delta).toMatchObject({ latest_after: old.latest_seq, latest: [{ id: added }],
    changed: [{ id: edit, content: 'updated' }, { id: remove, content: null }] })
  for (const full of [await read([range], old.view_v), await read(extend, null),
    await read([{ ...extend[0], to_seq: 1 }], old.view_v)]) {
    expect(full.latest?.map(row => row.id)).toEqual([edit, hide, added])
  }
  await db.query('UPDATE chat.messages SET deleted_for_user_ids=jsonb_build_array($2::text) WHERE id=$1', [hide, me])
  await publish()
  const reset = await read(extend, old.view_v)
  expect(reset).not.toHaveProperty('latest_after')
  expect(reset.changed).toEqual([])
  expect(reset.latest?.map(row => row.id)).toEqual([edit, added])
})

it('refreshes quoted previews even when the source is outside the stored range and the reply has no new event', async () => {
  const [me, other] = [await person(), await person()]
  const g = randomUUID()
  await db.query("INSERT INTO chat.chats(id,kind,name,creator_user_id) VALUES ($1,'group','quotes',$2)", [g, me])
  await db.query("INSERT INTO chat.chat_members(chat_id,user_id,role) VALUES ($1,$2,'owner'),($1,$3,'member')", [g, me, other])
  const publish = () => db.query('SET CONSTRAINTS ALL IMMEDIATE; SET CONSTRAINTS ALL DEFERRED')
  const source = await send(g, other)
  for (let i = 0; i < 29; i++) await send(g, me)
  const reply = randomUUID()
  await db.query("INSERT INTO chat.messages(id,chat_id,sender_user_id,content,content_type,reply_to_message_id) VALUES ($1,$2,$3,'reply','text',$4)", [reply, g, me, source])
  await publish()
  const before = await open(me, g, 0, [])
  expect(before.latest).toHaveLength(30)
  expect(before.latest?.at(-1)).toMatchObject({ id: reply, reply_to_content: 'hello' })
  const replyEvent = (before.latest?.at(-1) as { ev?: number })?.ev
  expect(replyEvent).toBeTypeOf('number')
  const extend = (a: Answer) => open(me, g, a.latest_seq, [{ from_seq: 2, to_seq: a.latest_seq, ev: a.ev, extend_tail: true }], a.view_v)
  await db.query("UPDATE chat.messages SET content='new words', edited_at=now() WHERE id=$1", [source])
  const next = await send(g, other)
  await publish()
  const edited = await extend(before)
  expect(edited).toMatchObject({ latest_after: before.latest_seq, latest: [{ id: next }],
    changed: [{ id: reply, reply_to_content: 'new words' }] })
  await db.query('UPDATE chat.messages SET deleted_at=now(), retracted_at=now() WHERE id=$1', [source])
  const last = await send(g, me)
  await publish()
  const removed = await extend(edited)
  expect(removed).toMatchObject({ latest_after: edited.latest_seq, latest: [{ id: last }],
    changed: [{ id: reply, ev: replyEvent, reply_to_content: null, reply_to_sender_user_id: null }] })
  await db.query("UPDATE chat.messages SET content='changed reply', edited_at=now() WHERE id=$1", [reply])
  await send(g, other)
  await publish()
  expect((await extend(removed)).changed).toMatchObject([{ id: reply, content: 'changed reply', reply_to_content: null }])
  await db.query('UPDATE chat.messages SET deleted_at=now() WHERE id = ANY($1::text[])', [[next, last]])
  await send(g, me)
  await publish()
  expect(await extend(removed)).not.toHaveProperty('latest_after')
})

it('keeps current sender and addressee identities and backfills after the entire stored page is deleted', async () => {
  const [me, sender, target] = [await person(), await person(), await person()]
  const g = randomUUID()
  await db.query("INSERT INTO chat.chats(id,kind,name,creator_user_id) VALUES ($1,'group','history',$2)", [g, me])
  await db.query("INSERT INTO chat.chat_members(chat_id,user_id,role) VALUES ($1,$2,'owner'),($1,$3,'member'),($1,$4,'member')", [g, me, sender, target])
  const publish = () => db.query('SET CONSTRAINTS ALL IMMEDIATE; SET CONSTRAINTS ALL DEFERRED')
  const older = await send(g, me)
  for (let i = 0; i < 29; i++) await send(g, me)
  await db.query("INSERT INTO chat.messages(id,chat_id,sender_user_id,content,content_type,to_user_ids) VALUES ($1,$2,$3,'mention','text',$4)", [randomUUID(), g, sender, [target]])
  await publish()
  const stored = await open(me, g, 0, [])
  const extend = (a: Answer) => open(me, g, a.latest_seq, [{ from_seq: 2, to_seq: a.latest_seq, ev: a.ev, extend_tail: true }], a.view_v)
  await db.query("UPDATE identity.users SET display_name='renamed' WHERE id = ANY($1::text[])", [[sender, target]])
  const next = await send(g, me)
  await publish()
  const updated = await extend(stored)
  expect(updated).toMatchObject({ latest: [{ id: next }], people: expect.arrayContaining([
    expect.objectContaining({ id: sender, display_name: 'renamed' }),
    expect.objectContaining({ id: target, display_name: 'renamed' }),
  ]) })
  await db.query('UPDATE chat.messages SET deleted_at=now() WHERE chat_id=$1 AND seq>=2', [g])
  const last = await send(g, me)
  await publish()
  const restored = await extend(updated)
  expect(restored).not.toHaveProperty('latest_after')
  expect(restored.latest?.map(row => row.id)).toEqual([older, last])
})
