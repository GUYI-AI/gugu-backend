import { randomUUID } from 'node:crypto'
import { Client } from 'pg'
import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from 'vitest'

// 20261129124500: identity.get_thread_messages returns each message's seq beside the columns it always returned.
// 20261129125000: chat.messages_by_id_as also takes #<seq> and returns seq, thread_root_id, is_whisper, to_user_ids.
let db: Client
let member: string, outsider: string, group: string

async function asUser<Row = Record<string, unknown>>(user: string, sql: string, values: unknown[] = []): Promise<Row[]> {
  await db.query("SELECT set_config('request.jwt.claims',$1,true)", [JSON.stringify({ sub: user, role: 'authenticated' })])
  await db.query('SET LOCAL ROLE authenticated')
  try { return (await db.query(sql, values)).rows as Row[] } finally { await db.query('RESET ROLE') }
}
const send = async (id: string, threadRootId: string | null = null, whisperTo: string | null = null) => db.query(
  `INSERT INTO chat.messages(id,chat_id,sender_user_id,content,thread_root_id,is_whisper,to_user_ids) VALUES($1,$2,$3,$4,$5,$6,$7)`,
  [id, group, member, `fixture ${id.slice(0, 4)}`, threadRootId, whisperTo !== null, whisperTo ? [whisperTo] : null])
const seqOf = async (id: string) => Number((await db.query('SELECT seq FROM chat.messages WHERE id=$1', [id])).rows[0].seq)

beforeAll(async () => {
  const url = new URL(process.env.GUGU_INTEGRATION_DATABASE_URL ?? '')
  if (!['postgres:', 'postgresql:'].includes(url.protocol) || !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)) {
    throw new Error('Requires the disposable loopback database')
  }
  db = new Client({ connectionString: url.href }); await db.connect()
})
afterAll(async () => { await db?.end() })
beforeEach(async () => {
  await db.query('BEGIN')
  ;[member, outsider, group] = [randomUUID(), randomUUID(), randomUUID()]
  await db.query("INSERT INTO identity.users(id,type,display_name) SELECT id,'human','Thread seq fixture' FROM unnest($1::text[]) id", [[member, outsider]])
  await db.query("INSERT INTO chat.chats(id,kind,name,creator_user_id) VALUES($1,'group','Thread seq fixture',$2)", [group, member])
  await db.query("INSERT INTO chat.chat_members(chat_id,user_id,role) VALUES($1,$2,'owner')", [group, member])
})
afterEach(async () => { await db.query('ROLLBACK') })

it('returns the root and its replies oldest first, each with its own seq', async () => {
  const root = randomUUID(), first = randomUUID(), second = randomUUID()
  await send(root); await send(randomUUID()); await send(first, root); await send(second, root)
  const rows = await asUser<{ content: string; seq: string }>(member,
    'SELECT content, seq FROM identity.get_thread_messages($1,$2)', [group, root])
  expect(rows.map(row => Number(row.seq))).toEqual([await seqOf(root), await seqOf(first), await seqOf(second)])
  expect(rows.map(row => row.content)).toEqual([root, first, second].map(id => `fixture ${id.slice(0, 4)}`))
  // The window keeps the newest p_limit messages, still oldest first.
  const last = await asUser<{ seq: string }>(member, 'SELECT seq FROM identity.get_thread_messages($1,$2,2)', [group, root])
  expect(last.map(row => Number(row.seq))).toEqual([await seqOf(first), await seqOf(second)])
})

it('reads nothing for a non-member and is not executable by anon', async () => {
  const root = randomUUID()
  await send(root)
  expect(await asUser(outsider, 'SELECT * FROM identity.get_thread_messages($1,$2)', [group, root])).toEqual([])
  const anon = await db.query("SELECT has_function_privilege('anon','identity.get_thread_messages(text,text,integer)','EXECUTE') AS granted")
  expect(anon.rows[0].granted).toBe(false)
})

it('messages_by_id_as finds #<seq> on any timeline of the chat, with where it lives and who sees it', async () => {
  // outsider joins as a plain member; party is the whisper's only recipient.
  const party = randomUUID()
  await db.query("INSERT INTO identity.users(id,type,display_name) VALUES($1,'human','Thread seq fixture')", [party])
  await db.query("INSERT INTO chat.chat_members(chat_id,user_id,role) VALUES($1,$2,'member'),($1,$3,'member')", [group, outsider, party])
  const root = randomUUID(), reply = randomUUID(), whisper = randomUUID()
  await send(root); await send(reply, root); await send(whisper, null, party)
  type Row = { id: string; seq: string; thread_root_id: string | null; is_whisper: boolean; to_user_ids: string[] | null }
  const bySeq = async (as: string, seq: number) =>
    asUser<Row>(as, 'SELECT id, seq, thread_root_id, is_whisper, to_user_ids FROM chat.messages_by_id_as($1,$2,$3)', [as, `#${seq}`, group])
  const [found] = await bySeq(member, await seqOf(reply))
  expect(found).toMatchObject({ id: reply, thread_root_id: root, is_whisper: false, to_user_ids: null })
  expect(Number(found!.seq)).toBe(await seqOf(reply))
  // By id the same columns come back; a whisper is read only by its parties.
  const [byId] = await asUser<Row>(party, 'SELECT id, thread_root_id, is_whisper, to_user_ids FROM chat.messages_by_id_as($1,$2,$3)', [party, whisper, group])
  expect(byId).toMatchObject({ id: whisper, thread_root_id: null, is_whisper: true, to_user_ids: [party] })
  expect(await bySeq(outsider, await seqOf(whisper))).toEqual([])
  expect(await bySeq(member, 999999)).toEqual([])
  // #<seq> counts in one chat: without p_chat_id it is refused.
  await db.query('SAVEPOINT no_chat')
  await db.query("SELECT set_config('request.jwt.claims',$1,true)", [JSON.stringify({ sub: member, role: 'authenticated' })])
  await db.query('SET LOCAL ROLE authenticated')
  const refused = await db.query('SELECT * FROM chat.messages_by_id_as($1,$2)', [member, '#1']).then(() => null, (error: Error) => error)
  await db.query('ROLLBACK TO SAVEPOINT no_chat')
  expect(refused?.message).toMatch(/p_chat_id/)
})
