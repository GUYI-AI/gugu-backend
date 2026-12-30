// Whose row in identity.users an account may read: every person's, its own agents', and another account's agent only
// while a conversation or a request links the two.
import { randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { BEGIN_READING_REVISIONS } from '../../support/revisionTransaction'

interface Db {
  connect(): Promise<void>
  end(): Promise<void>
  query<T = Record<string, unknown>>(sql: string, values?: unknown[]): Promise<{ rows: T[] }>
}
const { Client } = createRequire(import.meta.url)('pg') as { Client: new (options: { connectionString: string }) => Db }
const connectionString = process.env.GUGU_INTEGRATION_DATABASE_URL ?? ''
let db: Db
beforeAll(async () => {
  if (!['127.0.0.1', 'localhost', '[::1]'].includes(new URL(connectionString).hostname)) throw new Error('agent row tests require disposable loopback PostgreSQL')
  db = new Client({ connectionString })
  await db.connect()
})
afterAll(async () => { await db?.end() })

const [owner, viewer, outsider] = Array.from({ length: 3 }, () => randomUUID()) as [string, string, string]
const device = 'rows-' + randomUUID()

async function as<T = Record<string, unknown>>(user: string, sql: string, values: unknown[] = []) {
  await db.query("SELECT set_config('request.jwt.claims', $1, true)", [JSON.stringify({ sub: user, role: 'authenticated' })])
  await db.query('SET LOCAL ROLE authenticated')
  const { rows } = await db.query<T>(sql, values)
  await db.query('RESET ROLE')
  return rows
}
const reads = async (user: string, id: string) => (await as(user, 'SELECT id FROM identity.users WHERE id = $1', [id])).length === 1
/** Only `viewer` is linked to the agent; `outsider` never is. */
async function onlyViewerReads(id: string) {
  expect(await reads(viewer, id)).toBe(true)
  expect(await reads(outsider, id)).toBe(false)
}
async function newAgent(name: string) {
  const [row] = await as<{ id: string }>(owner, "SELECT id FROM identity.create_owned_agent($1,NULL,'claude-code',$2,NULL,NULL)", [name, device])
  return row!.id
}
async function newChat(kind: 'group' | 'dm' | 'topic', members: string[], source: { chat: string; message: string } | null = null) {
  const id = randomUUID()
  await db.query('INSERT INTO chat.chats(id,kind,name,creator_user_id,source_chat_id,source_message_id) VALUES ($1,$2,$3,$4,$5,$6)',
    [id, kind, kind === 'dm' ? null : 'rows', members[0], source?.chat ?? null, source?.message ?? null])
  for (const [i, member] of members.entries()) {
    await db.query('INSERT INTO chat.chat_members(chat_id,user_id,role) VALUES ($1,$2,$3)', [id, member, i === 0 && kind !== 'dm' ? 'owner' : 'member'])
  }
  return id
}
async function say(agent: string, chat: string) {
  const id = randomUUID()
  await as(owner, `SELECT chat.send_message_idempotent(p_message_id => $1, p_chat_id => $2, p_sender_user_id => $3, p_to_user_ids => '{}',
    p_content => 'hello', p_content_type => 'text', p_reply_to_message_id => NULL, p_thread_root_id => NULL, p_is_thread_root => false,
    p_is_whisper => false)`, [id, chat, agent])
  return id
}
const leave = (agent: string, chat: string) => db.query('DELETE FROM chat.chat_members WHERE chat_id = $1 AND user_id = $2', [chat, agent])

function rule(name: string, body: () => Promise<void>) {
  it(name, async () => {
    await db.query(BEGIN_READING_REVISIONS)
    try {
      await db.query('INSERT INTO auth.users(id,created_at) SELECT id::uuid, now() FROM unnest($1::text[]) id', [[owner, viewer, outsider]])
      await db.query("INSERT INTO identity.gugu_devices(device_id,user_id,label,hostname,platform) VALUES ($1,$2,'rows','rows','darwin')", [device, owner])
      await body()
    } finally { await db.query('ROLLBACK') }
  })
}

describe('reading an agent\'s row', () => {
  rule('people are readable by everyone; an agent with no links only by its owner, by every way to the row', async () => {
    const agent = await newAgent('Unlinked')
    expect(await reads(viewer, owner)).toBe(true)
    expect(await reads(owner, agent)).toBe(true)
    expect(await reads(viewer, agent)).toBe(false)
    expect(await as(viewer, 'SELECT id FROM identity.active_users WHERE id = $1', [agent])).toEqual([])
    expect(await as(viewer, 'SELECT id FROM identity.search_users($1)', ['Unlinked'])).toEqual([])
    expect(await as(viewer, "SELECT id FROM identity.users WHERE type = 'agent' AND owner_user_id = $1", [owner])).toEqual([])
  })
  rule('sharing a group links that agent alone, not its owner\'s others', async () => {
    const agent = await newAgent('Member'), other = await newAgent('Elsewhere')
    await newChat('group', [owner, viewer, agent])
    await onlyViewerReads(agent)
    expect(await reads(viewer, other)).toBe(false)
  })
  rule('a one-to-one conversation links the two before either has spoken', async () => {
    const agent = await newAgent('Direct')
    await newChat('dm', [viewer, agent])
    await onlyViewerReads(agent)
  })
  rule('an agent that spoke and left keeps its name on the messages; one that never spoke is gone', async () => {
    const spoke = await newAgent('Spoke'), silent = await newAgent('Silent')
    const group = await newChat('group', [owner, viewer, spoke, silent])
    await say(spoke, group)
    await leave(spoke, group)
    await leave(silent, group)
    await onlyViewerReads(spoke)
    expect(await as(viewer, 'SELECT sender_name FROM chat.messages_view WHERE chat_id = $1 AND sender_user_id = $2', [group, spoke])).toEqual([{ sender_name: 'Spoke' }])
    expect(await reads(viewer, silent)).toBe(false)
  })
  rule('a silent agent stays named after archival or removal, but only archival retains the seat', async () => {
    const archived = await newAgent('Archived'), deleted = await newAgent('Deleted')
    const room = await newChat('group', [owner, viewer, archived, deleted])
    await db.query('UPDATE identity.users SET session_archived_at = now() WHERE id = $1', [archived])
    await as(owner, 'SELECT identity.remove_owned_agent($1)', [deleted])
    await onlyViewerReads(archived)
    await onlyViewerReads(deleted)
    expect((await db.query('SELECT user_id FROM chat.chat_members WHERE chat_id=$1 AND user_id=ANY($2)', [room, [archived, deleted]])).rows)
      .toEqual([{ user_id: archived }])
    await leave(viewer, room)
    expect(await reads(viewer, deleted)).toBe(false)
  })
  rule('a departing owner takes the link of a silent, permanently removed agent along', async () => {
    const agent = await newAgent('Silent')
    const room = await newChat('group', [viewer, owner, agent])
    await as(owner, 'SELECT identity.remove_owned_agent($1)', [agent])
    expect(await reads(viewer, agent)).toBe(true)
    await leave(owner, room)
    expect(await reads(viewer, agent)).toBe(false)
  })
  rule('a removed agent has no read floor, while the parties to its old whisper keep theirs', async () => {
    const agent = await newAgent('Silent')
    const room = await newChat('group', [owner, viewer, outsider, agent])
    const whisper = randomUUID()
    await as(viewer, `INSERT INTO chat.messages(id,chat_id,sender_user_id,content,to_user_ids,is_whisper)
      VALUES($1,$2,$3,'whisper',ARRAY[$4::text],true)`, [whisper, room, viewer, agent])
    const visible = async (user: string) => (await as(user, 'SELECT id FROM chat.messages WHERE id=$1', [whisper])).length
    for (const remove of [false, true]) {
      if (remove) await as(owner, 'SELECT identity.remove_owned_agent($1)', [agent])
      expect([await visible(viewer), await visible(owner), await visible(outsider)]).toEqual([1, 1, 0])
    }
    expect((await db.query('SELECT chat.history_floor($1,$2) AS floor', [room, agent])).rows).toEqual([{ floor: null }])
    await leave(viewer, room)
    expect(await visible(viewer)).toBe(0)
  })
  rule('a deleted account, or one that left, reads no agent by the seat it had', async () => {
    const agent = await newAgent('Member')
    const group = await newChat('group', [owner, viewer, outsider, agent])
    expect([await reads(viewer, agent), await reads(outsider, agent)]).toEqual([true, true])
    await db.query('UPDATE identity.users SET removed_at = clock_timestamp() WHERE id = $1', [viewer])
    await as(outsider, 'SELECT chat.remove_group_member_as($1, $2, $2)', [group, outsider])
    expect((await db.query('SELECT user_id FROM chat.chat_members WHERE chat_id = $1 AND user_id = $2', [group, viewer])).rows).toHaveLength(1)
    expect([await reads(viewer, agent), await reads(outsider, agent)]).toEqual([false, false])
  })
  rule('an agent that left a group or was removed from it has no seat there', async () => {
    const left = await newAgent('Left'), removed = await newAgent('Removed')
    const group = await newChat('group', [viewer, owner, left, removed])
    await as(owner, 'SELECT chat.remove_group_member_as($1, $2, $2)', [group, left])
    await as(viewer, 'SELECT chat.remove_group_member_as($1, $2, $3)', [group, removed, viewer])
    expect((await db.query('SELECT 1 FROM chat.chat_members WHERE user_id = ANY($1)', [[left, removed]])).rows).toEqual([])
    expect(await reads(viewer, left)).toBe(false)
    expect(await reads(viewer, removed)).toBe(false)
  })
  rule('dissolving a group removes no seat: its members can still read it, and the names in it', async () => {
    const agent = await newAgent('Dissolved')
    const group = await newChat('group', [viewer, owner, agent])
    await as(viewer, 'SELECT chat.archive_group_as($1, $2)', [group, viewer])
    expect(await as(viewer, 'SELECT status FROM chat.chats WHERE id = $1', [group])).toEqual([{ status: 'archived' }])
    await onlyViewerReads(agent)
  })
  rule('archiving an agent closes its one-to-one conversations to the other side, name included', async () => {
    const agent = await newAgent('Closed')
    const dm = await newChat('dm', [viewer, agent])
    await db.query('UPDATE identity.users SET session_archived_at = now() WHERE id = $1', [agent])
    expect(await as(viewer, 'SELECT id FROM chat.chats WHERE id = $1', [dm])).toEqual([])
    expect(await reads(viewer, agent)).toBe(false)
  })
  rule('a topic is read through its source group', async () => {
    const agent = await newAgent('In topic')
    const group = await newChat('group', [owner, viewer, agent])
    const topic = await newChat('topic', [owner, agent], { chat: group, message: await say(owner, group) })
    await say(agent, topic)
    await leave(agent, topic)
    await leave(agent, group)
    await onlyViewerReads(agent)
  })
  rule('a request links the agent to whoever has to see it', async () => {
    const joins = await newAgent('Joins'), helper = await newAgent('Helper'), invites = await newAgent('Invites'), asked = await newAgent('Asked')
    const managed = await newChat('group', [viewer, outsider])
    await db.query('INSERT INTO chat.group_join_requests(chat_id,requester_user_id,requested_by_user_id) VALUES ($1,$2,$3)', [managed, joins, helper])
    // outsider is an ordinary member of that group; the helper asked on the other agent's behalf
    await onlyViewerReads(joins)
    await onlyViewerReads(helper)
    const [a, b] = [owner, viewer].sort()
    await db.query('INSERT INTO identity.friendships(id,user_a_id,user_b_id) VALUES ($1,$2,$3)', [randomUUID(), a, b])
    await as(owner, 'SELECT chat.request_agent_friend_contact(p_agent_user_id => $1, p_friend_user_id => $2, p_message => $3)', [invites, viewer, 'hi'])
    await onlyViewerReads(invites)
    await db.query("INSERT INTO identity.friend_requests(id,sender_id,receiver_id,status) VALUES ($1,$2,$3,'rejected')", [randomUUID(), viewer, asked])
    await onlyViewerReads(asked)
  })
})
