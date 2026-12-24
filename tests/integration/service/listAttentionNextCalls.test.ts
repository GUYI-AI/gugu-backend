import { randomUUID } from 'node:crypto'
import { Client } from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

/** list_attention(p_after) next_calls (20261212130000_list_attention_next_calls): the calls after a seq, on demand. */
const url = process.env.GUGU_INTEGRATION_DATABASE_URL ?? process.env.GUGU_DATABASE_URL ?? ''
let db: Client
beforeAll(async () => {
  const parsed = new URL(url)
  if (!['postgres:', 'postgresql:'].includes(parsed.protocol) || !['localhost', '127.0.0.1', '[::1]'].includes(parsed.hostname)) {
    throw new Error('listAttentionNextCalls requires disposable loopback PostgreSQL')
  }
  db = new Client({ connectionString: url })
  await db.connect()
  await db.query("SET statement_timeout='20s'")
})
const users: string[] = [], chats: string[] = []
afterAll(async () => {
  await db.query('DELETE FROM chat.chats WHERE id=ANY($1::text[])', [chats])
  await db.query('DELETE FROM auth.users WHERE id::text=ANY($1::text[])', [users])
  await db.query('DELETE FROM identity.users WHERE id=ANY($1::text[])', [users])
  await db.query('DELETE FROM chat.account_revision_heads WHERE user_id=ANY($1::text[])', [users])
  await db.end()
})

async function people(n: number): Promise<string[]> {
  const ids = Array.from({ length: n }, () => randomUUID())
  await db.query("INSERT INTO auth.users(id,email) SELECT id::uuid, id || '@list-attention-next.invalid' FROM unnest($1::text[]) id", [ids])
  await db.query("INSERT INTO identity.users(id,type,display_name) SELECT id,'human','list attention next test' FROM unnest($1::text[]) id ON CONFLICT (id) DO NOTHING", [ids])
  users.push(...ids)
  return ids
}
async function group(members: string[]): Promise<string> {
  const id = randomUUID()
  await db.query("INSERT INTO chat.chats(id,kind,name,creator_user_id,max_members) VALUES ($1,'group','list attention next test',$2,100)", [id, members[0]])
  await db.query("INSERT INTO chat.chat_members(chat_id,user_id,role) SELECT $1,u,CASE WHEN u=$2 THEN 'owner' ELSE 'member' END FROM unnest($3::text[]) u", [id, members[0], members])
  chats.push(id)
  return id
}
async function act(as: string, sql: string, values: unknown[]): Promise<void> {
  await db.query('BEGIN')
  try {
    await db.query("SELECT set_config('request.jwt.claims',$1,true)", [JSON.stringify({ sub: as, role: 'authenticated' })])
    await db.query(sql, values)
    await db.query('COMMIT')
  } catch (error) { await db.query('ROLLBACK'); throw error }
}
/** Read as `user` through the client role, rolled back. */
async function readAs<T>(user: string, sql: string, values: unknown[]): Promise<T[]> {
  await db.query('BEGIN')
  try {
    await db.query("SELECT set_config('request.jwt.claims',$1,true)", [JSON.stringify({ sub: user, role: 'authenticated' })])
    await db.query('SET LOCAL ROLE authenticated')
    return (await db.query<T>(sql, values)).rows
  } finally { await db.query('ROLLBACK') }
}
type SendOpts = { to?: string[]; whisper?: boolean; thread?: string; group?: { id: string; size: number } }
async function send(chat: string, from: string, opts: SendOpts = {}): Promise<number> {
  const id = randomUUID()
  await act(from, `INSERT INTO chat.messages(id,chat_id,sender_user_id,content,to_user_ids,is_whisper,thread_root_id,send_group_id,send_group_size)
    VALUES ($1,$2,$3,'calls',$4,$5,$6,$7,$8)`,
    [id, chat, from, opts.to ?? [], opts.whisper ?? false, opts.thread ?? null, opts.group?.id ?? null, opts.group?.size ?? null])
  return Number((await db.query<{ seq: string }>('SELECT seq FROM chat.messages WHERE id=$1', [id])).rows[0]!.seq)
}
type Attention = { calls: string; first_call_seq: string | null; next_calls: number[] | null }
async function attention(who: string, chat: string, after?: number, limit?: number): Promise<Attention> {
  const sql = after === undefined ? 'SELECT calls, first_call_seq, next_calls FROM chat.list_attention($1)'
    : limit === undefined ? 'SELECT calls, first_call_seq, next_calls FROM chat.list_attention($1, $2)'
    : 'SELECT calls, first_call_seq, next_calls FROM chat.list_attention($1, $2, $3)'
  const [row] = await readAs<Attention>(who, sql, [[chat], ...(after === undefined ? [] : [after]), ...(limit === undefined ? [] : [limit])])
  return row!
}
const readTo = (who: string, chat: string, seq: number) =>
  act(who, 'UPDATE chat.chat_members SET last_read_seq=$3 WHERE chat_id=$1 AND user_id=$2', [chat, who, seq])

describe('list_attention next_calls', () => {
  it('steps from first_call through the calls first_call counts, in order, a multi-file send once, past the read position', async () => {
    const [a, b, c] = await people(3) as [string, string, string]
    const chat = await group([a, b, c])
    await send(chat, a)
    const named = await send(chat, a, { to: [b] })
    const root = await send(chat, c)
    const rootId = (await db.query<{ id: string }>('SELECT id FROM chat.messages WHERE chat_id=$1 AND seq=$2', [chat, root])).rows[0]!.id
    await send(chat, a, { to: [b], thread: rootId })          // a thread reply: not in the main line
    const everyone = await send(chat, c, { to: ['*'] })
    await send(chat, a, { to: [c], whisper: true })            // a whisper to someone else
    await send(chat, b, { to: [b] })                           // my own
    const album = { id: randomUUID(), size: 2 }
    const firstFile = await send(chat, a, { to: [b], group: album })
    await send(chat, a, { to: [b], group: album })
    const deleted = await send(chat, a, { to: [b] })
    await db.query('UPDATE chat.messages SET deleted_at=now() WHERE chat_id=$1 AND seq=$2', [chat, deleted])
    const tail = await send(chat, c)

    // Without p_after the answer is what it was: no next_calls.
    const plain = await attention(b, chat)
    expect(plain).toMatchObject({ first_call_seq: String(named), next_calls: null })
    expect(await attention(b, chat, 0)).toMatchObject({ next_calls: [named, everyone, firstFile] })
    // The first step is first_call; each later step asks after the current one.
    expect((await attention(b, chat, named)).next_calls).toEqual([everyone, firstFile])
    expect((await attention(b, chat, everyone, 1)).next_calls).toEqual([firstFile])
    expect((await attention(b, chat, firstFile)).next_calls).toEqual([])
    // Opening moves the read position to the tail; the steps captured at open still answer.
    await readTo(b, chat, tail)
    expect((await attention(b, chat, named)).next_calls).toEqual([everyone, firstFile])
  })

  it('takes one conversation and a limit of 1..99, and gives nothing in a conversation I hold no seat in', async () => {
    const [a, b, outsider] = await people(3) as [string, string, string]
    const chat = await group([a, b])
    const other = await group([a, b])
    const seqs: number[] = []
    for (let i = 0; i < 105; i++) seqs.push(await send(chat, a, { to: [b] }))
    expect((await attention(b, chat, 0)).next_calls).toEqual(seqs.slice(0, 20))
    expect((await attention(b, chat, seqs[49]!, 99)).next_calls).toEqual(seqs.slice(50, 105).slice(0, 99))
    await expect(attention(b, chat, 0, 100)).rejects.toThrow('limit must be 1..99')
    await expect(readAs(b, 'SELECT * FROM chat.list_attention($1, 0)', [[chat, other]])).rejects.toThrow('exactly one conversation')
    await expect(readAs(b, 'SELECT * FROM chat.list_attention(NULL, 0)', [])).rejects.toThrow('exactly one conversation')
    expect(await readAs(outsider, 'SELECT chat_private.next_call_seqs($1, 0, 20) AS seqs', [chat])).toEqual([{ seqs: [] }])
    expect((await db.query("SELECT has_function_privilege('anon','chat.list_attention(text[],bigint,integer)','EXECUTE') AS a, has_function_privilege('anon','chat_private.next_call_seqs(text,bigint,integer)','EXECUTE') AS b")).rows[0])
      .toEqual({ a: false, b: false })
  })
})
