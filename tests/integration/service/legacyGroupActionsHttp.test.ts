import { createClient } from '@supabase/supabase-js'
import { randomUUID } from 'node:crypto'
import pg from 'pg'
import { afterAll, beforeAll, expect, it } from 'vitest'

const api = process.env.GUGU_INTEGRATION_SUPABASE_URL!
const auth = { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false }
const device = () => createClient(api, process.env.VITE_SUPABASE_ANON_KEY!, { auth })
const room = randomUUID()
let userId: string
let db: pg.Client
let admin: ReturnType<typeof createClient>
let first: ReturnType<typeof device>, second: ReturnType<typeof device>

beforeAll(async () => {
  const database = process.env.GUGU_INTEGRATION_DATABASE_URL!
  for (const url of [api, database]) {
    if (new URL(url).hostname !== '127.0.0.1') throw new Error('Local integration fixture required')
  }
  db = new pg.Client({ connectionString: database })
  await db.connect()
  admin = createClient(api, process.env.GUGU_INTEGRATION_SERVICE_ROLE_KEY!, { auth })
  const email = randomUUID() + '@legacy-group.invalid', password = randomUUID()
  const created = await admin.auth.admin.createUser({ email, password, email_confirm: true })
  if (created.error) throw created.error
  userId = created.data.user.id
  first = device()
  second = device()
  for (const client of [first, second]) {
    const login = await client.auth.signInWithPassword({ email, password })
    if (login.error) throw login.error
  }
  await db.query("INSERT INTO chat.chats(id,kind,name,creator_user_id) VALUES ($1,'group','Original',$2)", [room,userId])
  await db.query("INSERT INTO chat.chat_members(chat_id,user_id,role) VALUES ($1,$2,'owner')", [room,userId])
})

afterAll(async () => {
  try {
    if (userId) {
      await db.query('DELETE FROM chat.chats WHERE id=$1', [room])
      const deleted = await admin.auth.admin.deleteUser(userId)
      if (deleted.error) throw deleted.error
    }
  } finally { await db?.end() }
})

it('shares a manual unread mark between two logins without moving the read cursor', async () => {
  const { rows: [message] } = await db.query(
    "INSERT INTO chat.messages(id,chat_id,sender_user_id,content,content_type) VALUES ($1,$2,$3,'Hello','text') RETURNING seq",
    [randomUUID(),room,userId],
  )
  const seq = Number(message.seq)
  expect(seq).toBeGreaterThan(0)
  const read = { p_chat_id: room, p_stream_id: 'main:' + room, p_seq: seq, p_thread_root_id: null }
  const seen = await first.schema('chat').rpc('mark_stream_read', read)
  expect(seen.error).toBeNull()
  expect(seen.data).toMatchObject([{ last_read_seq: seq, is_marked_unread: false }])

  const marked = await first.schema('chat').rpc('mark_unread', { p_chat_id: room })
  expect(marked.error).toBeNull()
  expect(marked.data).toMatchObject([{ last_read_seq: seq, is_marked_unread: true }])
  async function membership(client: ReturnType<typeof device>) {
    const result = await client.schema('chat').rpc('list_conversation_memberships', { p_chat_ids: [room] })
    expect(result.error).toBeNull()
    return result.data.find((row: { user_id: string }) => row.user_id === userId)
  }
  expect(await membership(second)).toMatchObject(marked.data[0])
  const cleared = await second.schema('chat').rpc('mark_stream_read', read)
  expect(cleared.error).toBeNull()
  expect(cleared.data).toMatchObject([{ last_read_seq: seq, is_marked_unread: false }])
  expect(await membership(first)).toMatchObject({ last_read_seq: seq, is_marked_unread: false })
})

it('rejects the whole settings update when hide_history is present and allows ordinary edits', async () => {
  const update = (changes: Record<string, unknown>) => first.schema('chat').rpc('update_group_as', {
    p_chat_id: room, p_changes: changes, p_as_user_id: userId,
  })
  const stored = async () => (await db.query('SELECT name,hide_history FROM chat.chats WHERE id=$1', [room])).rows[0]
  const before = await stored()
  for (const changes of [{ hide_history: true }, { name: 'Unexpected', hide_history: false }]) {
    const rejected = await update(changes)
    expect(rejected.error).toMatchObject({ code: 'GHH01', message: '隐藏历史功能已下线，设置未更改' })
    expect(await stored()).toEqual(before)
  }
  expect((await update({ name: 'Renamed' })).error).toBeNull()
  expect(await stored()).toEqual({ ...before, name: 'Renamed' })
  expect((await update({ unknown_setting: true })).error?.message).toBe('invalid_group_changes')
})
