import { randomUUID } from 'node:crypto'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

/**
 * Who a message calls (20261201142000): chat.message_calls is written once with the message, for people; readers filter
 * when they read. chat.list_attention answers first_unread / calls / first_call per conversation of the caller.
 * The equivalence with chat.list_unread_locators_for_chats over a whole restored copy of a development database is checked outside the suite; these
 * cells pin each rule.
 */
const url = process.env.GUGU_INTEGRATION_DATABASE_URL ?? process.env.GUGU_DATABASE_URL ?? ''
let db: pg.Client
beforeAll(async () => {
  const parsed = new URL(url)
  if (!['postgres:', 'postgresql:'].includes(parsed.protocol) || !['localhost', '127.0.0.1', '[::1]'].includes(parsed.hostname)) {
    throw new Error('messageCalls requires disposable loopback PostgreSQL')
  }
  db = new pg.Client({ connectionString: url })
  await db.connect()
  await db.query("SET statement_timeout='10s'")
})
const users: string[] = [], chats: string[] = [], devices: string[] = []
afterAll(async () => {
  await db.query('DELETE FROM chat.chats WHERE id=ANY($1::text[])', [chats])
  await db.query('DELETE FROM identity.users WHERE id=ANY($1::text[]) AND type=$2', [users, 'agent'])
  await db.query('DELETE FROM identity.gugu_devices WHERE device_id=ANY($1::text[])', [devices])
  await db.query('DELETE FROM auth.users WHERE id::text=ANY($1::text[])', [users])
  await db.query('DELETE FROM identity.users WHERE id=ANY($1::text[])', [users])
  await db.query('DELETE FROM chat.account_revision_heads WHERE user_id=ANY($1::text[])', [users])
  await db.end()
})

async function people(n: number): Promise<string[]> {
  const ids = Array.from({ length: n }, () => randomUUID())
  await db.query("INSERT INTO auth.users(id,email) SELECT id::uuid, id || '@calls.invalid' FROM unnest($1::text[]) id", [ids])
  await db.query("INSERT INTO identity.users(id,type,display_name) SELECT id,'human','calls test' FROM unnest($1::text[]) id ON CONFLICT (id) DO NOTHING", [ids])
  users.push(...ids)
  return ids
}
async function agentOf(owner: string): Promise<string> {
  const id = randomUUID(), device = `calls-${randomUUID()}`
  await db.query("INSERT INTO identity.gugu_devices(device_id,user_id,label,hostname,platform) VALUES ($1,$2,'calls','isolated','linux')", [device, owner])
  await db.query("INSERT INTO identity.users(id,type,display_name,owner_user_id,device_id) VALUES ($1,'agent','calls agent',$2,$3)", [id, owner, device])
  users.push(id); devices.push(device)
  return id
}
async function chat(kind: 'group' | 'dm', members: string[]): Promise<string> {
  const id = randomUUID()
  await db.query("INSERT INTO chat.chats(id,kind,name,creator_user_id) VALUES ($1,$2,'calls test',$3)", [id, kind, members[0]])
  await db.query("INSERT INTO chat.chat_members(chat_id,user_id,role,listen_mode) SELECT $1,u,CASE WHEN u=$2 THEN 'owner' ELSE 'member' END,'passive' FROM unnest($3::text[]) u", [id, members[0], members])
  // A direct conversation's rows are published to its members' lists when it is first written to; publish them here.
  if (kind === 'dm') await db.query('UPDATE chat.chat_members SET inbox_published_at=now() WHERE chat_id=$1', [id])
  if (kind === 'dm') await db.query("INSERT INTO identity.friendships(user_a_id,user_b_id) VALUES (LEAST($1::text,$2::text),GREATEST($1::text,$2::text)) ON CONFLICT DO NOTHING", [members[0], members[1]])
  chats.push(id)
  return id
}
async function send(c: string, sender: string | null, opts: { to?: string[]; whisper?: boolean; reply?: string; content_type?: string; webhook?: string } = {}): Promise<string> {
  const id = randomUUID()
  await db.query(`INSERT INTO chat.messages(id,chat_id,sender_user_id,content,content_type,to_user_ids,is_whisper,reply_to_message_id,via_webhook)
    VALUES ($1,$2,$3,'calls',$4,$5,$6,$7,$8)`, [id, c, sender, opts.content_type ?? (sender === null && !opts.webhook ? 'system' : 'text'),
    opts.to ?? null, opts.whisper ?? false, opts.reply ?? null, opts.webhook ?? null])
  return id
}
async function webhook(c: string, creator: string): Promise<string> {
  const id = randomUUID()
  await db.query("INSERT INTO chat.group_webhooks(id,chat_id,name,token,created_by) VALUES ($1,$2,'Alerts',$3,$4)",
    [id, c, 'ggwh_' + randomUUID().replace(/-/g, '').padEnd(40, 'x').slice(0, 40), creator])
  return id
}
async function calls(message: string): Promise<Array<{ user_id: string; reason: string }>> {
  return (await db.query<{ user_id: string; reason: string }>('SELECT user_id,reason FROM chat.message_calls WHERE message_id=$1 ORDER BY user_id', [message])).rows
}
type Attention = { first_unread_id: string | null; calls: number; first_call_id: string | null }
async function attention(as: string, c: string): Promise<Attention | undefined> {
  await db.query('BEGIN')
  try {
    await db.query("SELECT set_config('request.jwt.claims',$1,true)", [JSON.stringify({ sub: as, role: 'authenticated' })])
    const row = (await db.query<Attention & { calls: string }>('SELECT first_unread_id,calls,first_call_id FROM chat.list_attention(ARRAY[$1])', [c])).rows[0]
    return row && { first_unread_id: row.first_unread_id, calls: Number(row.calls), first_call_id: row.first_call_id }
  } finally { await db.query('ROLLBACK') }
}

describe('who a message calls', () => {
  it('keeps the same recipients and reasons for a mixed batch of groups and DMs', async () => {
    const [a, b, c, blocked] = await people(4)
    const agent = await agentOf(a!)
    const g = await chat('group', [a!, b!, c!, blocked!, agent])
    const dm = await chat('dm', [a!, b!])
    await db.query("INSERT INTO chat.contacts(owner_user_id,contact_user_id,state) VALUES ($1,$2,'blocked')", [blocked, a])
    const parent = await send(g, c!)
    const cases: [string, string, string[][]][] = [
      [g, await send(g, a!, { to: [agent] }), []],
      [g, await send(g, a!, { to: [blocked!, b!] }), [[b!, 'named']]],
      [g, await send(g, a!, { reply: parent }), [[c!, 'reply']]],
      [g, await send(g, a!, { reply: parent, to: [c!] }), [[c!, 'named']]],
      [g, await send(g, a!, { reply: parent, whisper: true, to: [b!] }), [[b!, 'named']]],
      [g, await send(g, a!, { to: ['*'] }), [['*', 'everyone']]],
      [dm, await send(dm, a!), [[b!, 'peer']]],
      [dm, await send(dm, b!, { to: [a!] }), [[a!, 'named']]],
    ]
    const ids = cases.map(([, id]) => id)
    const { rows } = await db.query(`SELECT r.chat_id, r.message_id, r.user_id, r.reason, r.seq = m.seq AS same_seq
      FROM chat.message_call_rows($1) r JOIN chat.messages m ON m.id=r.message_id
      ORDER BY array_position($1::text[], r.message_id), r.user_id`, [ids])
    expect(rows).toEqual(cases.flatMap(([chat_id, message_id, expected]) =>
      expected.map(([user_id, reason]) => ({ chat_id, message_id, user_id, reason, same_seq: true }))))
    for (const [, id, expected] of cases) {
      expect(await calls(id)).toEqual(expected.map(([user_id, reason]) => ({ user_id, reason })))
    }
  })

  it('exposes one ordered call and live recipient state without expanding a whisper to other members', async () => {
    const [a, b, c] = await people(3)
    const g = await chat('group', [a!, b!, c!])
    const message = await send(g, a!, { whisper: true, to: [b!] })
    const recipients = async () => (await db.query(`SELECT user_id, seq > last_read_seq AS unread
      FROM chat_private.message_recipient_state WHERE message_id = $1 AND user_id <> $2`, [message, a])).rows
    expect((await db.query('SELECT user_id,reason FROM chat_private.message_call_stream WHERE message_id = $1', [message])).rows)
      .toEqual([{ user_id: b, reason: 'named' }])
    expect(await recipients()).toEqual([{ user_id: b, unread: true }])
    await db.query('UPDATE chat.chat_members SET last_read_seq=(SELECT seq FROM chat.messages WHERE id=$1) WHERE chat_id=$2 AND user_id=$3', [message, g, b])
    expect(await recipients()).toEqual([{ user_id: b, unread: false }])
    await db.query('UPDATE chat.messages SET deleted_for_user_ids=jsonb_build_array($1::text) WHERE id=$2', [b, message])
    expect(await recipients()).toEqual([])
  })

  it('names people, not agents or the sender; @all is one row whatever the group size', async () => {
    const [a, b, c] = await people(3)
    const agent = await agentOf(a!)
    const small = await chat('group', [a!, b!, c!, agent])
    const m = await send(small, a!, { to: [b!, agent, a!] })
    expect(await calls(m)).toEqual([{ user_id: b!, reason: 'named' }])
    const big = await chat('group', [a!, ...(await people(60))])
    const everyoneSmall = await send(small, a!, { to: ['*'] }), everyoneBig = await send(big, a!, { to: ['*'] })
    expect(await calls(everyoneSmall)).toEqual([{ user_id: '*', reason: 'everyone' }])
    expect(await calls(everyoneBig)).toEqual([{ user_id: '*', reason: 'everyone' }])
  })

  it('records a reply to the replied message\'s author, a whisper to its recipients, and in a direct conversation every message', async () => {
    const [a, b, c] = await people(3)
    const g = await chat('group', [a!, b!, c!])
    const mine = await send(g, a!)
    expect(await calls(await send(g, b!, { reply: mine }))).toEqual([{ user_id: a!, reason: 'reply' }])
    expect(await calls(await send(g, b!, { reply: mine, to: [a!] }))).toEqual([{ user_id: a!, reason: 'named' }])
    expect(await calls(await send(g, b!, { whisper: true, to: [c!] }))).toEqual([{ user_id: c!, reason: 'named' }])
    expect(await calls(await send(g, b!))).toEqual([])
    const dm = await chat('dm', [a!, b!])
    expect(await calls(await send(dm, b!))).toEqual([{ user_id: a!, reason: 'peer' }])
    expect(await calls(await send(dm, null)), 'a sender-less notice calls nobody').toEqual([])
  })

  it('a whispered reply calls its recipient, not the author it answers, even one who can read it as the agent\'s owner', async () => {
    const [owner, b, c] = await people(3)
    const agent = await agentOf(owner!)
    const g = await chat('group', [owner!, b!, c!, agent])
    const mine = await send(g, owner!)
    expect(await calls(await send(g, b!, { whisper: true, to: [agent], reply: mine }))).toEqual([])
    expect(await calls(await send(g, b!, { whisper: true, to: [c!], reply: mine }))).toEqual([{ user_id: c!, reason: 'named' }])
    expect(await calls(await send(g, b!, { whisper: true, to: [owner!], reply: mine }))).toEqual([{ user_id: owner!, reason: 'named' }])
    expect(await attention(owner!, g)).toMatchObject({ calls: 1 })
  })

  it('a webhook post calls who it names; any other sender-less message calls nobody', async () => {
    const [me, b] = await people(2)
    const g = await chat('group', [me!, b!])
    const hook = await webhook(g, b!)
    const posted = await send(g, null, { webhook: hook, to: [me!] })
    expect(await calls(posted)).toEqual([{ user_id: me!, reason: 'named' }])
    expect(await calls(await send(g, null, { to: [me!] })), 'no sender and no webhook').toEqual([])
    expect(await calls(await send(g, null, { webhook: hook })), 'a webhook post that names nobody').toEqual([])
    expect(await attention(me!, g)).toEqual({ first_unread_id: posted, calls: 1, first_call_id: posted })
  })
})

describe('attention', () => {
  it('in a group: nothing unread, then unread without calls, then the calls that name me, call everyone or reply to me', async () => {
    const [me, b] = await people(2)
    const g = await chat('group', [me!, b!])
    expect(await attention(me!, g)).toEqual({ first_unread_id: null, calls: 0, first_call_id: null })
    const mine = await send(g, me!)
    expect(await attention(me!, g)).toEqual({ first_unread_id: null, calls: 0, first_call_id: null })
    const plain = await send(g, b!)
    expect(await attention(me!, g)).toEqual({ first_unread_id: plain, calls: 0, first_call_id: null })
    const named = await send(g, b!, { to: [me!] })
    await send(g, b!, { to: ['*'] })
    await send(g, b!, { reply: mine })
    expect(await attention(me!, g)).toEqual({ first_unread_id: plain, calls: 3, first_call_id: named })
    await db.query('UPDATE chat.chat_members SET last_read_seq=(SELECT seq FROM chat.messages WHERE id=$1) WHERE chat_id=$2 AND user_id=$3', [named, g, me])
    expect(await attention(me!, g)).toMatchObject({ calls: 2 })
  })

  it('does not count my own agent replying to me, a reply whose target was deleted, or a message hidden for me', async () => {
    const [me, b] = await people(2)
    const agent = await agentOf(me!)
    const g = await chat('group', [me!, b!, agent])
    const mine = await send(g, me!)
    expect(await calls(await send(g, agent, { reply: mine })), 'my own agent replying to me').toEqual([])
    const hidden = await send(g, b!, { to: [me!] })
    await db.query('UPDATE chat.messages SET deleted_for_user_ids=jsonb_build_array($2::text) WHERE id=$1', [hidden, me])
    expect(await calls(await send(g, b!, { reply: await send(g, b!) })), 'replying to yourself calls nobody').toEqual([])
    await db.query('UPDATE chat.messages SET deleted_at=now() WHERE id=$1', [mine])
    const toDeleted = await send(g, b!, { reply: mine })
    expect(await calls(toDeleted), 'a reply calls only while its target is public').toEqual([])
    expect(await attention(me!, g)).toMatchObject({ calls: 0, first_call_id: null })
  })

  it('in a direct conversation counts every message from the other side, and first_call is only an explicit call', async () => {
    const [me, b] = await people(2)
    const dm = await chat('dm', [me!, b!])
    const first = await send(dm, b!)
    await send(dm, b!)
    const named = await send(dm, b!, { to: [me!] })
    expect(await attention(me!, dm)).toEqual({ first_unread_id: first, calls: 3, first_call_id: named })
  })

  it('reads a backfilled message the same as a new one; the backfill ran once, in its release, and cannot run again', async () => {
    const [me, b] = await people(2)
    const g = await chat('group', [me!, b!])
    const named = await send(g, b!, { to: [me!] })
    const fresh = await attention(me!, g)
    await db.query('DELETE FROM chat.message_calls WHERE message_id=$1', [named])
    expect(await attention(me!, g)).toMatchObject({ calls: 0 })
    // What the release's backfill wrote for each existing message: the same rows, from the same rule.
    await db.query('INSERT INTO chat.message_calls (message_id, chat_id, seq, user_id, reason) SELECT r.* FROM chat.message_call_rows(ARRAY[$1]) r', [named])
    expect(await attention(me!, g)).toEqual(fresh)
    expect((await db.query("SELECT to_regprocedure('chat.backfill_message_calls(integer)') AS f")).rows).toEqual([{ f: null }])
  })
})
