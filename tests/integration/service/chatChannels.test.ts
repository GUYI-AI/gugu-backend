import { randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

/**
 * Channel delivery, first part (20261201143000): what a message sends at commit on chat:<chat>, chat:<group>:head and
 * user:<person>, who may read each channel, and the list_rows / open_chat reads.
 */
interface Client {
  connect(): Promise<void>
  end(): Promise<void>
  query<T = Record<string, unknown>>(sql: string, values?: unknown[]): Promise<{ rows: T[] }>
}
const { Client: PgClient } = createRequire(import.meta.url)('pg') as { Client: new (config: { connectionString: string }) => Client }
const url = process.env.GUGU_INTEGRATION_DATABASE_URL ?? process.env.GUGU_DATABASE_URL ?? ''
let db: Client
beforeAll(async () => {
  const parsed = new URL(url)
  if (!['postgres:', 'postgresql:'].includes(parsed.protocol) || !['localhost', '127.0.0.1', '[::1]'].includes(parsed.hostname)) {
    throw new Error('chatChannels requires disposable loopback PostgreSQL')
  }
  db = new PgClient({ connectionString: url })
  await db.connect()
  await db.query("SET statement_timeout='10s'")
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
  await db.query("INSERT INTO auth.users(id,email) SELECT id::uuid, id || '@channels.invalid' FROM unnest($1::text[]) id", [ids])
  await db.query("INSERT INTO identity.users(id,type,display_name) SELECT id,'human','channels test' FROM unnest($1::text[]) id ON CONFLICT (id) DO NOTHING", [ids])
  users.push(...ids)
  return ids
}
async function chat(kind: 'group' | 'dm', members: string[]): Promise<string> {
  const id = randomUUID()
  await db.query("INSERT INTO chat.chats(id,kind,name,creator_user_id,max_members) VALUES ($1,$2,'channels test',$3,GREATEST(100,$4::int))",
    [id, kind, members[0], members.length])
  await db.query("INSERT INTO chat.chat_members(chat_id,user_id,role) SELECT $1,u,CASE WHEN u=$2 THEN 'owner' ELSE 'member' END FROM unnest($3::text[]) u", [id, members[0], members])
  if (kind === 'dm') {
    await db.query('UPDATE chat.chat_members SET inbox_published_at=now() WHERE chat_id=$1', [id])
    await db.query("INSERT INTO identity.friendships(user_a_id,user_b_id) VALUES (LEAST($1::text,$2::text),GREATEST($1::text,$2::text)) ON CONFLICT DO NOTHING", [members[0], members[1]])
  }
  chats.push(id)
  return id
}
type Sent = { topic: string; event: string; payload: Record<string, any> }
/** Run one transaction as `as`, and return the channel events it sent. */
async function act(as: string, sql: string, values: unknown[]): Promise<Sent[]> {
  const before = (await db.query<{ t: string }>('SELECT clock_timestamp()::text AS t')).rows[0]!.t
  await db.query('BEGIN')
  try {
    await db.query("SELECT set_config('request.jwt.claims',$1,true)", [JSON.stringify({ sub: as, role: 'authenticated' })])
    await db.query(sql, values)
    await db.query('COMMIT')
  } catch (error) { await db.query('ROLLBACK'); throw error }
  return (await db.query<Sent>(`SELECT topic,event,payload FROM realtime.messages
    WHERE inserted_at >= $1::timestamptz AND (topic LIKE 'chat:%' OR topic LIKE 'user:%') AND topic LIKE ANY($2) ORDER BY topic,event`,
    [before, chats.map(c => `chat:${c}%`).concat(users.map(u => `user:${u}`))])).rows
}
/** Read as `user` through the client role, in a transaction that is rolled back. */
async function readAs<T>(user: string, sql: string, values: unknown[]): Promise<T[]> {
  await db.query('BEGIN')
  try {
    await db.query("SELECT set_config('request.jwt.claims',$1,true)", [JSON.stringify({ sub: user, role: 'authenticated' })])
    await db.query('SET LOCAL ROLE authenticated')
    return (await db.query<T>(sql, values)).rows
  } finally { await db.query('ROLLBACK') }
}
const send = (c: string, from: string, opts: { to?: string[]; whisper?: boolean } = {}) => {
  const id = randomUUID()
  return { id, sql: 'INSERT INTO chat.messages(id,chat_id,sender_user_id,content,to_user_ids,is_whisper) VALUES ($1,$2,$3,$4,$5,$6)',
    values: [id, c, from, 'channels', opts.to ?? null, opts.whisper ?? false] }
}
const shape = (events: Sent[]) => events.map(e => `${e.event} ${e.topic.replace(/[0-9a-f-]{36}/g, id => users.includes(id) ? `user${users.indexOf(id)}` : `chat${chats.indexOf(id)}`)}`)

describe('who may join a channel', () => {
  it('members join a chat and its head; a topic\'s source-group members join the topic without a seat; an outsider neither', async () => {
    const [a, b, outsider] = await people(3)
    const g = await chat('group', [a!, b!])
    const source = send(g, a!)
    await act(a!, source.sql, source.values)
    const topic = randomUUID(); chats.push(topic)
    await db.query("INSERT INTO chat.chats(id,kind,name,creator_user_id,source_chat_id,source_message_id) VALUES ($1,'topic','t',$2,$3,$4)", [topic, a, g, source.id])
    await db.query("INSERT INTO chat.chat_members(chat_id,user_id,role) VALUES ($1,$2,'owner')", [topic, a])
    const topics = [`chat:${g}`, `chat:${g}:head`, `chat:${topic}`, `user:${b}`]
    // Realtime admits a join when the joiner may read a private broadcast row of that topic (realtime.messages RLS).
    const sees = async (who: string) => {
      await db.query('BEGIN')
      try {
        await db.query("INSERT INTO realtime.messages(topic,extension,event,payload,private) SELECT t,'broadcast','join-probe','{}',true FROM unnest($1::text[]) t", [topics])
        await db.query("SELECT set_config('request.jwt.claims',$1,true)", [JSON.stringify({ sub: who, role: 'authenticated' })])
        await db.query('SET LOCAL ROLE authenticated')
        return (await db.query<{ topic: string }>("SELECT DISTINCT topic FROM realtime.messages WHERE event='join-probe' AND topic=ANY($1) ORDER BY topic", [topics])).rows.map(r => r.topic).sort()
      } finally { await db.query('ROLLBACK') }
    }
    // b is in the group but holds no seat in the topic: an observer, who reads the topic's messages (can_see_topic).
    expect(await sees(b!)).toEqual([`chat:${g}`, `chat:${g}:head`, `chat:${topic}`, `user:${b}`].sort())
    expect(await sees(outsider!)).toEqual([])
  })
})

describe('channel events', () => {
  it('a new group message: message on the chat, head on the group carrying who it calls, nothing per person, one ev', async () => {
    const [a, b, c, d] = await people(4)
    const g = await chat('group', [a!, b!, c!, d!])
    const m = send(g, a!, { to: [b!] })
    const events = await act(a!, m.sql, m.values)
    expect(events.map(e => [e.event, e.topic]).sort()).toEqual([['head', `chat:${g}:head`], ['message', `chat:${g}`]])
    const message = events.find(e => e.event === 'message')!.payload
    const head = events.find(e => e.event === 'head')!.payload
    expect(message.row).toMatchObject({ id: m.id, chat_id: g, content: 'channels', ev: message.ev, reactions: [], deliveries: [], delivery_blocks: [] })
    expect(message.row).not.toHaveProperty('deleted_for_user_ids')
    expect(head).toMatchObject({ chat_id: g, head_seq: 1, seq: 1, message_id: m.id, sender_user_id: a, preview: { id: m.id, preview: 'channels' }, calls: [b] })
    expect(head).not.toHaveProperty('to_all')
    // Three people named: still one head and nothing on anyone's own channel; calls from the same call rows.
    const three = send(g, a!, { to: [b!, c!, d!] })
    const named = await act(a!, three.sql, three.values)
    expect(named.filter(e => e.event === 'head').length).toBe(1)
    expect(named.filter(e => e.topic.startsWith('user:'))).toEqual([])
    const rows = (await db.query<{ user_id: string }>('SELECT user_id FROM chat.message_calls WHERE message_id=$1 ORDER BY user_id', [three.id])).rows.map(r => r.user_id)
    expect(named.find(e => e.event === 'head')!.payload.calls).toEqual(rows)
    expect(rows.sort()).toEqual([b, c, d].sort())
    const plain = send(g, a!)
    expect((await act(a!, plain.sql, plain.values)).find(e => e.event === 'head')!.payload.calls).toEqual([])
  })

  it('files sent together carry their send group in every summary, so a notification can show them once', async () => {
    const [a, b] = await people(2)
    const g = await chat('group', [a!, b!]), d = await chat('dm', [a!, b!])
    // Each file of one send is its own message and commit; attachment_commit joins it to the send through these settings.
    const file = (c: string, group: string) => {
      const id = randomUUID()
      return { id, sql: `WITH joined AS (SELECT set_config('chat.send_group_message', $1, true), set_config('chat.send_group', $4 || ':2', true))
        INSERT INTO chat.messages(id,chat_id,sender_user_id,content,to_user_ids) SELECT $1,$2,$3,'file',$5 FROM joined`, values: [id, c, a, group, [b]] }
    }
    const group = randomUUID(), first = file(g, group), second = file(g, group)
    const heads = [...await act(a!, first.sql, first.values), ...await act(a!, second.sql, second.values)].filter(e => e.event === 'head')
    expect(heads.map(e => [e.payload.message_id, e.payload.preview.send_group_id, e.payload.preview.send_group_size]))
      .toEqual([[first.id, group, 2], [second.id, group, 2]])
    const alone = send(g, a!)
    expect((await act(a!, alone.sql, alone.values)).find(e => e.event === 'head')!.payload.preview.send_group_id).toBeNull()
    // A direct conversation's summaries are built by the same code: the call and the sender's head carry it too.
    const direct = file(d, randomUUID())
    const own = (await act(a!, direct.sql, direct.values)).filter(e => e.topic.startsWith('user:'))
    expect(own.map(e => [e.event, e.payload.preview.send_group_id]).sort()).toEqual([['call', direct.values[3]], ['head', direct.values[3]]])
  })

  it('@all goes out once, as calls ["*"] on the head event; a reaction is a message event with the raw reaction', async () => {
    const [a, b] = await people(2)
    const g = await chat('group', [a!, b!])
    const m = send(g, a!, { to: ['*'] })
    const events = await act(a!, m.sql, m.values)
    expect(events.map(e => e.event).sort()).toEqual(['head', 'message'])
    expect(events.find(e => e.event === 'head')!.payload.calls).toEqual(['*'])
    const reacted = await act(b!, "INSERT INTO chat.message_reactions(message_id,user_id,emoji) VALUES ($1,$2,'👍')", [m.id, b])
    expect(reacted.map(e => e.event)).toEqual(['message'])
    expect(reacted[0]!.payload.row.reactions).toEqual([{ user_id: b, emoji: '👍' }])
    expect(reacted[0]!.payload.ev).toBe(events.find(e => e.event === 'message')!.payload.ev + 1)
  })

  it('a transaction that sends a message and reacts to it sends one complete message event', async () => {
    const [a, b, c] = await people(3)
    const g = await chat('group', [a!, b!, c!])
    const m = send(g, a!)
    const events = await act(a!, `WITH m AS (${m.sql} RETURNING id)
      INSERT INTO chat.message_reactions(message_id,user_id,emoji) SELECT id, u, '👍' FROM m, unnest($7::text[]) u`, [...m.values, [b, c]])
    expect(events.map(e => e.event).sort()).toEqual(['head', 'message'])
    expect(events.find(e => e.event === 'message')!.payload.row.reactions).toHaveLength(2)
  })

  it('a whisper: hidden on the chat, the content only to its recipient (call) and its sender (sent), no summary', async () => {
    const [a, b, c] = await people(3)
    const g = await chat('group', [a!, b!, c!])
    const m = send(g, a!, { to: [b!], whisper: true })
    const events = await act(a!, m.sql, m.values)
    expect(events.map(e => [e.event, e.topic]).sort()).toEqual([['call', `user:${b}`], ['hidden', `chat:${g}`], ['sent', `user:${a}`]].sort())
    const hidden = events.find(e => e.event === 'hidden')!.payload
    expect(Object.keys(hidden).filter(k => k !== 'id').sort()).toEqual(['ev', 'seq'])
    expect(hidden.seq).toBe(Number((await db.query<{ seq: string }>('SELECT seq FROM chat.messages WHERE id=$1', [m.id])).rows[0]!.seq))
  })

  it('a whisper with an agent in it: its owner gets the row as their own copy, once, and reads it (20261222170000)', async () => {
    const [owner, other, bystander] = await people(3)
    const agent = randomUUID(); users.push(agent)
    const device = 'channels-' + agent
    await db.query("INSERT INTO identity.gugu_devices(device_id,user_id,label,hostname,platform) VALUES ($1,$2::uuid,'t','t','darwin')", [device, owner])
    await db.query("INSERT INTO identity.users(id,type,display_name,owner_user_id,device_id) VALUES ($1,'agent','channels agent',$2,$3)", [agent, owner, device])
    const g = await chat('group', [owner!, other!, bystander!, agent])
    // To the agent, and from it: each time the owner gets one sent with the row; nobody else in the group hears it.
    for (const m of [send(g, other!, { to: [agent], whisper: true }), send(g, agent, { to: [other!], whisper: true })]) {
      const sender = m.values[2] as string
      const events = await act(sender === agent ? owner! : sender, m.sql, m.values)
      const ownerCopies = events.filter(e => e.topic === `user:${owner}`)
      expect(ownerCopies.map(e => e.event)).toEqual(['sent'])
      expect(ownerCopies[0]!.payload).toMatchObject({ chat_id: g, row: { id: m.id, is_whisper: true } })
      expect(events.some(e => e.topic === `user:${bystander}`)).toBe(false)
      expect(await readAs(owner!, 'SELECT id FROM chat.messages_view WHERE id=$1', [m.id])).toEqual([{ id: m.id }])
      expect(await readAs(bystander!, 'SELECT id FROM chat.messages_view WHERE id=$1', [m.id])).toEqual([])
    }
    // The owner whispering to their own agent already has their sent copy: no second one.
    const own = send(g, owner!, { to: [agent], whisper: true })
    expect((await act(owner!, own.sql, own.values)).filter(e => e.topic === `user:${owner}`).map(e => e.event)).toEqual(['sent'])
  })

  it('a direct message: one event on each person\'s own channel, call for the one it calls, head (no head_seq) for the sender', async () => {
    const [a, b] = await people(2)
    const d = await chat('dm', [a!, b!])
    const m = send(d, a!)
    const events = await act(a!, m.sql, m.values)
    expect(events.map(e => [e.event, e.topic]).sort()).toEqual([['call', `user:${b}`], ['head', `user:${a}`], ['message', `chat:${d}`]].sort())
    const head = events.find(e => e.event === 'head')!.payload
    expect(head).toMatchObject({ chat_id: d, seq: 1, message_id: m.id, sender_user_id: a, preview: { id: m.id, preview: 'channels' } })
    expect(head).not.toHaveProperty('head_seq')
    expect(events.find(e => e.event === 'call')!.payload.preview, 'one preview, the same shape in a call').toEqual(head.preview)
    expect(events.find(e => e.event === 'call')!.payload.reason, 'a direct message calls the other side, but not explicitly').toBe('peer')
    // A sender-less notice calls no one: both people get the summary.
    const notice = await act(a!, "INSERT INTO chat.messages(id,chat_id,sender_user_id,content,content_type) VALUES ($1,$2,NULL,'notice','system')", [randomUUID(), d])
    expect(notice.filter(e => e.topic.startsWith('user:')).map(e => [e.event, e.topic]).sort()).toEqual([['head', `user:${a}`], ['head', `user:${b}`]].sort())
  })

  it('my agent sends for me in a direct conversation: I get exactly one sent, with the preview; the other side a call', async () => {
    const [owner, other] = await people(2)
    const d = await chat('dm', [owner!, other!])
    const id = randomUUID()
    const events = await act(owner!, `WITH m AS (INSERT INTO chat.messages(id,chat_id,sender_user_id,content) VALUES ($1,$2,$3,'from my agent') RETURNING id)
      INSERT INTO chat.message_agent_sends(message_id,owner_user_id,agent_user_id,request_id,agent_name) SELECT id,$3,NULL,$4,'Helper' FROM m`,
      [id, d, owner, randomUUID()])
    const personal = events.filter(e => e.topic.startsWith('user:'))
    expect(personal.map(e => [e.event, e.topic]).sort()).toEqual([['call', `user:${other}`], ['sent', `user:${owner}`]].sort())
    const sent = personal.find(e => e.event === 'sent')!.payload, call = personal.find(e => e.event === 'call')!.payload
    // The row comes on the conversation channel; the owner's copy carries only their own layer and their list position.
    expect(sent).not.toHaveProperty('row')
    expect(sent).toMatchObject({ chat_id: d, message_id: id, seq: 1, agent_sender: { name: 'Helper' } })
    expect(events.find(e => e.event === 'message')!.payload.row.agent_sender, 'the row is the same for every reader').toBeNull()
    expect(sent.preview).toEqual(call.preview)
    expect(sent.preview).toMatchObject({ id, preview: 'from my agent' })
  })

  it('a direct conversation with my own agent: its message calls me, once; its held-delivery notice calls no one and sends no summary', async () => {
    const [owner] = await people(1)
    const agent = randomUUID(); users.push(agent)
    const device = 'channels-' + agent
    await db.query("INSERT INTO identity.gugu_devices(device_id,user_id,label,hostname,platform) VALUES ($1,$2::uuid,'t','t','darwin')", [device, owner])
    await db.query("INSERT INTO identity.users(id,type,display_name,owner_user_id,device_id) VALUES ($1,'agent','channels agent',$2,$3)", [agent, owner, device])
    const d = await chat('dm', [owner!, agent])
    const reply = send(d, agent)
    expect((await act(owner!, reply.sql, reply.values)).filter(e => e.topic.startsWith('user:')).map(e => [e.event, e.topic]))
      .toEqual([['call', `user:${owner}`]])
    const held = randomUUID()
    const pending = await act(owner!, `INSERT INTO chat.messages(id,chat_id,sender_user_id,content,content_type,client_message_id)
      VALUES ($1,$2,$3,'held','system','turn-failure:' || $1 || ':notAdmitted')`, [held, d, agent])
    expect(pending.filter(e => e.topic.startsWith('user:'))).toEqual([])
    expect((await db.query('SELECT count(*)::int AS n FROM chat.message_calls WHERE message_id=$1', [held])).rows[0]).toEqual({ n: 0 })
  })

  it('my activity in a native conversation reaches my own channel only, as self activity with the time', async () => {
    const [owner, other] = await people(2)
    const agent = randomUUID(); users.push(agent)
    const device = 'channels-' + agent
    await db.query("INSERT INTO identity.gugu_devices(device_id,user_id,label,hostname,platform) VALUES ($1,$2::uuid,'t','t','darwin')", [device, owner])
    await db.query("INSERT INTO identity.users(id,type,display_name,owner_user_id,device_id) VALUES ($1,'agent','channels agent',$2,$3)", [agent, owner, device])
    const d = await chat('dm', [owner!, agent])
    const at = new Date(Date.now() + 60_000).toISOString()
    const events = await act(owner!, 'SELECT chat.publish_native_conversation_message($1,$2,$3,$4,$5,$6)', [device, agent, randomUUID(), randomUUID(), d, at])
    expect(events.filter(e => e.event === 'row')).toEqual([])
    expect(events.filter(e => e.topic === `user:${other}`)).toEqual([])
    const self = events.filter(e => e.event === 'self')
    expect(self.map(e => [e.topic, e.payload.chat_id, e.payload.kind])).toEqual([[`user:${owner}`, d, 'activity']])
    // The value is what list_rows has in my seat: set directly, no read.
    const [row] = await readAs<{ membership: { native_personal_activity_at: string; native_personal_activity_revision: string } }>(owner!, 'SELECT membership FROM chat.list_rows($1)', [[d]])
    expect(new Date(self[0]!.payload.value).getTime()).toBe(new Date(row!.membership.native_personal_activity_at).getTime())
    expect(String(self[0]!.payload.version)).toBe(String(row!.membership.native_personal_activity_revision))
  })

  it('deleting a whisper: a row with its seq to its sender and each recipient only; nothing on the head channel', async () => {
    const [a, b, c] = await people(3)
    const g = await chat('group', [a!, b!, c!])
    const rows = (events: Sent[]) => events.filter(e => e.event === 'row').map(e => [e.topic, e.payload.chat_id, e.payload.seq]).sort()
    const w1 = send(g, a!, { to: [b!], whisper: true })
    await act(a!, w1.sql, w1.values)
    // c, a member who never received it, gets nothing.
    expect(rows(await act(a!, 'UPDATE chat.messages SET deleted_at=now() WHERE id=$1', [w1.id]))).toEqual([[`user:${a}`, g, 1], [`user:${b}`, g, 1]].sort())
  })

  it('deleting any public message, or editing the latest: a row event to everyone who sees the list row', async () => {
    const [a, b] = await people(2)
    const d = await chat('dm', [a!, b!]), g = await chat('group', [a!, b!])
    const people_ = (events: Sent[]) => events.filter(e => e.event === 'row').map(e => [e.topic, e.payload.chat_id, e.payload.seq ?? null]).sort()
    const [olderD, latestD] = [send(d, a!), send(d, a!)]
    for (const m of [olderD, latestD]) await act(a!, m.sql, m.values)
    // Deleted, latest or not: a row with its seq to each person.
    expect(people_(await act(a!, 'UPDATE chat.messages SET deleted_at=now() WHERE id=$1', [olderD.id]))).toEqual([[`user:${a}`, d, 1], [`user:${b}`, d, 1]].sort())
    expect(people_(await act(a!, 'UPDATE chat.messages SET deleted_at=now() WHERE id=$1', [latestD.id]))).toEqual([[`user:${a}`, d, 2], [`user:${b}`, d, 2]].sort())
    const [olderG, latestG] = [send(g, a!), send(g, a!)]
    for (const m of [olderG, latestG]) await act(a!, m.sql, m.values)
    // Edited: only the latest (the preview), with no seq.
    expect(people_(await act(a!, "UPDATE chat.messages SET content='edited', edited_at=now() WHERE id=$1", [olderG.id])), 'not the latest').toEqual([])
    expect(people_(await act(a!, "UPDATE chat.messages SET content='edited', edited_at=now() WHERE id=$1", [latestG.id]))).toEqual([[`chat:${g}:head`, g, null]])
    expect(people_(await act(a!, 'UPDATE chat.messages SET deleted_at=now() WHERE id=$1', [latestG.id]))).toEqual([[`chat:${g}:head`, g, 2]])
    expect((await act(a!, 'UPDATE chat.messages SET deleted_at=now() WHERE id=$1', [latestG.id])).filter(e => e.event === 'row'), 'nothing changed').toEqual([])
  })

  // A group message brings one head event, never one per member, and no sender branches on the group's size. Any
  // per-member event would add at least one for the third member (whether or not it skips the sender), so a group of
  // 3 against a group of 2 shows it; a larger group shows nothing more and costs an account erasure per member.
  it('sends the same number of rows for a message to a group of 2 and of 3', async () => {
    const small = await chat('group', await people(2)), large = await chat('group', await people(3))
    const sender = async (c: string) => (await db.query<{ u: string }>("SELECT user_id AS u FROM chat.chat_members WHERE chat_id=$1 AND role='owner'", [c])).rows[0]!.u
    const count = async (c: string) => {
      const from = await sender(c), m = send(c, from)
      return (await act(from, m.sql, m.values)).length
    }
    expect(await count(small)).toBe(await count(large))
  })
})

describe('channel access', () => {
  it('members read their conversation and summary channels, people only their own', async () => {
    const [a, b, outsider] = await people(3)
    const g = await chat('group', [a!, b!])
    const m = send(g, a!, { to: [b!] })
    await act(a!, m.sql, m.values)
    const visible = async (as: string, topic: string) => {
      await db.query('BEGIN')
      try {
        await db.query("SELECT set_config('request.jwt.claims',$1,true)", [JSON.stringify({ sub: as, role: 'authenticated' })])
        await db.query('SET LOCAL ROLE authenticated')
        return Number((await db.query<{ n: string }>('SELECT count(*) AS n FROM realtime.messages WHERE topic=$1', [topic])).rows[0]!.n)
      } finally { await db.query('ROLLBACK') }
    }
    expect(await visible(b!, `chat:${g}`)).toBeGreaterThan(0)
    expect(await visible(b!, `chat:${g}:head`)).toBeGreaterThan(0)
    expect(await visible(b!, `user:${b}`)).toBeGreaterThan(0)
    expect(await visible(outsider!, `chat:${g}`)).toBe(0)
    expect(await visible(outsider!, `chat:${g}:head`)).toBe(0)
    expect(await visible(a!, `user:${b}`)).toBe(0)
  })
})

describe('reads', () => {
  async function as<T>(user: string, sql: string, values: unknown[]): Promise<T[]> {
    await db.query('BEGIN')
    try {
      await db.query("SELECT set_config('request.jwt.claims',$1,true)", [JSON.stringify({ sub: user, role: 'authenticated' })])
      await db.query('SET LOCAL ROLE authenticated')
      return (await db.query<T>(sql, values)).rows
    } finally { await db.query('ROLLBACK') }
  }
  it('list_rows answers each conversation with its preview, my seat, head_seq and attention in one request', async () => {
    const [a, b] = await people(2)
    const g = await chat('group', [a!, b!]), d = await chat('dm', [a!, b!])
    const m1 = send(g, a!, { to: [b!] }), m2 = send(d, a!)
    await act(a!, m1.sql, m1.values); await act(a!, m2.sql, m2.values)
    const rows = await as<Record<string, any>>(b!, 'SELECT * FROM chat.list_rows($1)', [[g, d]])
    expect(rows.map(r => r.chat.id)).toEqual([d, g])
    expect(rows.find(r => r.chat.id === g)).toMatchObject({ head_seq: '1', latest_seq: '1', calls: '1',
      first_unread: { message_id: m1.id, seq: 1 }, first_call: { message_id: m1.id, seq: 1 },
      membership: { user_id: b, chat_id: g }, preview: { id: m1.id } })
    expect(rows.find(r => r.chat.id === d)).toMatchObject({ head_seq: null, calls: '1', first_call: null })
  })

  it('keeps both author positions correct after a bulk sender change', async () => {
    const [a, b, c] = await people(3)
    const room = await chat('group', [a!, b!, c!])
    for (const author of [a!, b!, b!, b!]) {
      const message = send(room, author)
      await act(author, message.sql, message.values)
    }
    const head = async () => (await db.query('SELECT latest_author,latest_seq,previous_author,previous_seq,preview_seq FROM chat_private.list_heads WHERE chat_id=$1', [room])).rows[0]
    await db.query('UPDATE chat.messages SET sender_user_id=$2 WHERE chat_id=$1 AND seq=2', [room, c])
    expect(await head()).toMatchObject({ latest_author: b, latest_seq: '4', previous_author: c, previous_seq: '2' })
    await db.query('UPDATE chat.messages SET sender_user_id=NULL WHERE chat_id=$1 AND sender_user_id=$2', [room, b])
    expect(await head()).toMatchObject({ latest_author: c, latest_seq: '2', previous_author: a, previous_seq: '1', preview_seq: '4' })
  })

  it('keeps the last two different public authors and the addressed reader’s partial cursor', async () => {
    const [a, b, other] = await people(3)
    const g = await chat('group', [a!, b!, other!])
    const sendOne = async (from: string, to: string[] = [], whisper = false) => {
      const m = send(g, from, { to, whisper })
      await act(from, m.sql, m.values)
      return m.id
    }
    await sendOne(a!, [b!])
    await sendOne(b!)
    await sendOne(b!)
    await sendOne(a!, [b!], true)
    await sendOne(b!)
    const [head] = (await db.query('SELECT * FROM chat_private.list_heads WHERE chat_id=$1', [g])).rows
    expect(head).toMatchObject({ latest_author: b, latest_seq: '5', previous_author: a, previous_seq: '1', preview_seq: '5' })
    const personal = async () => (await db.query('SELECT user_id,read_seq,calls,first_call_seq,latest_call_seq FROM chat_private.personal_list_calls WHERE chat_id=$1', [g])).rows
    expect(await personal()).toEqual([{ user_id: b, read_seq: '0', calls: '2', first_call_seq: '1', latest_call_seq: '4' }])
    await act(b!, 'UPDATE chat.chat_members SET last_read_seq=$3 WHERE chat_id=$1 AND user_id=$2', [g,b,1])
    expect(await personal()).toEqual([{ user_id: b, read_seq: '1', calls: '1', first_call_seq: '4', latest_call_seq: '4' }])
    await act(b!, 'UPDATE chat.chat_members SET last_read_seq=$3 WHERE chat_id=$1 AND user_id=$2', [g,b,4])
    expect(await personal()).toEqual([{ user_id: b, read_seq: '4', calls: '0', first_call_seq: null, latest_call_seq: null }])
  })

  it('open_chat: a new member gets the latest page; a known range gets only what changed after its ev', async () => {
    const [a, b] = await people(2)
    const g = await chat('group', [a!, b!])
    const m1 = send(g, a!), m2 = send(g, a!)
    await act(a!, m1.sql, m1.values); await act(a!, m2.sql, m2.values)
    const [fresh] = await as<{ v: any }>(b!, "SELECT chat.open_chat($1,0,'[]') AS v", [g])
    expect(fresh!.v.latest.map((r: any) => r.id)).toEqual([m1.id, m2.id])
    const ev = fresh!.v.ev
    await act(b!, "INSERT INTO chat.message_reactions(message_id,user_id,emoji) VALUES ($1,$2,'👍')", [m1.id, b])
    await act(a!, 'UPDATE chat.messages SET deleted_at=now() WHERE id=$1', [m2.id])
    const [again] = await as<{ v: any }>(b!, 'SELECT chat.open_chat($1,2,$2) AS v', [g, JSON.stringify([{ from_seq: 1, to_seq: 2, ev }])])
    expect(again!.v).toMatchObject({ ev: ev + 2, latest_seq: 2, latest: null })
    expect(again!.v.changed.map((r: any) => [r.id, r.deleted_at === null, r.content])).toEqual([[m1.id, true, 'channels'], [m2.id, false, null]])
    await expect(as(await people(1).then(p => p[0]!), "SELECT chat.open_chat($1,0,'[]')", [g])).rejects.toThrow(/not a member/)
    expect(again!.v.room).toEqual({ roster: { v: 1 }, settings: { v: 0 }, tasks: { v: 0 }, announcements: { v: 0 } })
    const [range] = await as<{ v: any }>(b!, 'SELECT chat.changed_in($1,1,1,$2) AS v', [g, ev])
    expect(range!.v.map((r: any) => r.id)).toEqual([m1.id])
  })

  it('sync_snapshot with attention answers list_rows\' three per conversation and no unread; without it, as before', async () => {
    const [a, b, c] = await people(3)
    const g = await chat('group', [a!, b!, c!]), d = await chat('dm', [a!, b!]), quiet = await chat('group', [b!, c!])
    for (const m of [send(g, a!), send(g, a!, { to: [b!] }), send(g, c!, { to: ['*'] }), send(d, a!), send(d, a!)]) await act(m.values[2] as string, m.sql, m.values)
    // A conversation with no message is still on the list (a new group); its seat is published.
    await db.query('UPDATE chat.chat_members SET inbox_published_at=now() WHERE chat_id=$1', [quiet])
    const [fresh] = await as<{ v: any }>(b!, 'SELECT chat.sync_snapshot(true) AS v', [])
    const [old] = await as<{ v: any }>(b!, 'SELECT chat.sync_snapshot() AS v', [])
    // Every conversation has exactly one preview row: released clients require one per conversation.
    expect(fresh!.v.previews.map((x: any) => x.chat_id).sort()).toEqual(fresh!.v.chats.map((x: any) => x.id).sort())
    expect(fresh!.v.previews.find((x: any) => x.chat_id === quiet)).toEqual({ chat_id: quiet, id: null, created_at: null,
      preview: null, seq: null, content_type: null, sender_user_id: null, client_message_id: null, preview_source: null, retracted_at: null })
    expect(fresh!.v).not.toHaveProperty('unread')
    expect(old!.v).not.toHaveProperty('attention')
    expect(old!.v.unread.length).toBeGreaterThan(0)
    const { attention: _a, ...freshRest } = fresh!.v, { unread: _u, ...oldRest } = old!.v
    expect(freshRest).toEqual(oldRest)
    const rows = await as<{ chat: { id: string }; first_unread: any; calls: string; first_call: any }>(b!, 'SELECT * FROM chat.list_rows()', [])
    const fromRows = Object.fromEntries(rows.map(r => [r.chat.id, { first_unread: r.first_unread, calls: Number(r.calls), first_call: r.first_call }]))
    // The same shape as list_rows: nested positions, and only list_rows' fields.
    for (const x of fresh!.v.attention) expect(Object.keys(x).sort()).toEqual(['calls', 'chat_id', 'first_call', 'first_unread', 'head_seq', 'latest_call', 'latest_seq'])
    const fromSnapshot = Object.fromEntries(fresh!.v.attention.map((x: any) => [x.chat_id, {
      first_unread: x.first_unread, calls: Number(x.calls), first_call: x.first_call }]))
    expect(fromSnapshot).toEqual(fromRows)
    expect(fromSnapshot[g]).toMatchObject({ calls: 2 })
    expect(fromSnapshot[d]).toMatchObject({ calls: 2, first_call: null })
  })

  it('a topic row carries its source group\'s head_seq: the head event of a topic message equals list_rows and the snapshot', async () => {
    const [a, b] = await people(2)
    const g = await chat('group', [a!, b!])
    const source = send(g, a!)
    await act(a!, source.sql, source.values)
    const topic = randomUUID(); chats.push(topic)
    await db.query("INSERT INTO chat.chats(id,kind,name,creator_user_id,source_chat_id,source_message_id) VALUES ($1,'topic','t',$2,$3,$4)", [topic, a, g, source.id])
    await db.query("INSERT INTO chat.chat_members(chat_id,user_id,role) VALUES ($1,$2,'owner'),($1,$3,'member')", [topic, a, b])
    await db.query('UPDATE chat.chat_members SET inbox_published_at=now() WHERE chat_id=$1', [topic])
    const m = send(topic, a!)
    const head = (await act(a!, m.sql, m.values)).find(e => e.event === 'head')!.payload
    expect(head).toMatchObject({ chat_id: g, topic_id: topic })
    const [row] = await as<{ head_seq: string; latest_seq: string }>(b!, 'SELECT head_seq, latest_seq FROM chat.list_rows($1)', [[topic]])
    expect(Number(row!.head_seq)).toBe(head.head_seq)
    expect(Number(row!.latest_seq)).toBe(head.seq)
    const [snapshot] = await as<{ v: any }>(b!, 'SELECT chat.sync_snapshot(true) AS v', [])
    expect(snapshot!.v.attention.find((x: any) => x.chat_id === topic)).toMatchObject({ head_seq: head.head_seq, latest_seq: head.seq })
    expect(snapshot!.v.attention.find((x: any) => x.chat_id === g)).toMatchObject({ head_seq: head.head_seq, latest_seq: 1 })
  })

  it('events_since: the events after an ev in order, another person\'s whisper as hidden, truncated over the limit', async () => {
    const [a, b, c] = await people(3)
    const g = await chat('group', [a!, b!, c!])
    const first = send(g, a!)
    await act(a!, first.sql, first.values)
    const [start] = await as<{ v: any }>(b!, "SELECT chat.open_chat($1,0,'[]') AS v", [g])
    const whisper = send(g, a!, { to: [c!], whisper: true }), plain = send(g, a!)
    await act(a!, whisper.sql, whisper.values); await act(a!, plain.sql, plain.values)
    await act(c!, "INSERT INTO chat.message_reactions(message_id,user_id,emoji) VALUES ($1,$2,'👍')", [first.id, c])
    const [since] = await as<{ v: any }>(b!, 'SELECT chat.events_since($1,$2) AS v', [g, start!.v.ev])
    expect(since!.v.truncated).toBe(false)
    expect(since!.v.events.map((e: any) => [e.event, e.row?.id ?? e.seq])).toEqual([['hidden', 2], ['message', plain.id], ['message', first.id]])
    const [cut] = await as<{ v: any }>(b!, 'SELECT chat.events_since($1,$2,2) AS v', [g, start!.v.ev])
    expect(cut!.v).toMatchObject({ truncated: true })
    expect(cut!.v.events).toHaveLength(2)
  })
})

describe('room, list, own state and reads', () => {
  const only = (events: Sent[], event: string) => events.filter(e => e.event === event)
  const head = async (c: string) => (await db.query<{ next_ev: string; next_head_seq: string }>(
    'SELECT next_ev, next_head_seq FROM chat.chat_event_heads WHERE chat_id=$1', [c])).rows[0]

  it('a read moves read on the conversation and self on my channel, without taking an ev', async () => {
    const [a, b] = await people(2)
    const g = await chat('group', [a!, b!])
    const m = send(g, a!)
    await act(a!, m.sql, m.values)
    const before = await head(g)
    const events = await act(b!, 'UPDATE chat.chat_members SET last_read_seq=1, version=version+1 WHERE chat_id=$1 AND user_id=$2', [g, b])
    expect(shape(events)).toEqual([`read chat:chat${chats.indexOf(g)}`, `self user:user${users.indexOf(b!)}`])
    expect(only(events, 'read')[0]!.payload).toMatchObject({ user_id: b, last_read_seq: 1, version: 1 })
    expect(only(events, 'self')[0]!.payload).toMatchObject({ chat_id: g, kind: 'read', value: 1, version: 1 })
    expect(await head(g)).toEqual(before)
    const pinned = await act(b!, 'UPDATE chat.chat_members SET is_pinned=true WHERE chat_id=$1 AND user_id=$2', [g, b])
    expect(pinned.map(e => [e.event, e.payload.kind, e.payload.value])).toEqual([['self', 'pin', true]])
    const muted = await act(b!, "UPDATE chat.chat_members SET notification_level='none' WHERE chat_id=$1 AND user_id=$2", [g, b])
    expect(muted.map(e => [e.event, e.payload.kind, e.payload.value])).toEqual([['self', 'mute', 'none']])
  })

  it('my list: joined, left, removed and archived on my channel; roster on the conversation, once per transaction', async () => {
    const [a, b, c, d] = await people(4)
    const g = await chat('group', [a!])
    const joined = await act(a!, "INSERT INTO chat.chat_members(chat_id,user_id,role) VALUES ($1,$2,'member'),($1,$3,'member')", [g, b, c])
    expect(only(joined, 'list').map(e => [e.topic, e.payload.kind]).sort()).toEqual([[`user:${b}`, 'joined'], [`user:${c}`, 'joined']].sort())
    // Creating the group added its first member (roster 1); this transaction adds two, one event.
    expect(only(joined, 'room').map(e => e.payload)).toEqual([expect.objectContaining({ kind: 'roster', v: 2 })])
    // A group's roster change is also on its head, with the same version and no head_seq (20261212200507).
    expect(only(joined, 'roster').map(e => [e.topic, e.payload.chat_id, e.payload.v, e.payload.head_seq])).toEqual([[`chat:${g}:head`, g, 2, undefined]])
    const left = await act(b!, 'DELETE FROM chat.chat_members WHERE chat_id=$1 AND user_id=$2', [g, b])
    expect(only(left, 'list').map(e => e.payload.kind)).toEqual(['left'])
    const removed = await act(a!, 'DELETE FROM chat.chat_members WHERE chat_id=$1 AND user_id=$2', [g, c])
    expect(only(removed, 'list').map(e => e.payload.kind)).toEqual(['removed'])
    expect(only(removed, 'room').map(e => e.payload.v)).toEqual([4])
    expect(only(removed, 'roster').map(e => [e.topic, e.payload.v])).toEqual([[`chat:${g}:head`, 4]])
    await act(a!, "INSERT INTO chat.chat_members(chat_id,user_id,role) VALUES ($1,$2,'member')", [g, d])
    const archived = await act(a!, "UPDATE chat.chats SET status='archived' WHERE id=$1", [g])
    expect(only(archived, 'list').map(e => [e.topic, e.payload.kind]).sort()).toEqual([[`user:${a}`, 'archived'], [`user:${d}`, 'archived']].sort())
  })

  it('a direct conversation joins each person\'s list once, when it is opened (published), not at its unpublished seats', async () => {
    const [a, b] = await people(2)
    await db.query("INSERT INTO identity.friendships(user_a_id,user_b_id) VALUES (LEAST($1::text,$2::text),GREATEST($1::text,$2::text)) ON CONFLICT DO NOTHING", [a, b])
    const opened = await act(a!, 'SELECT chat.open_dm($1)', [b])
    const lists = opened.filter(e => e.event === 'list')
    expect(lists.map(e => [e.topic, e.payload.kind]).sort()).toEqual([[`user:${a}`, 'joined'], [`user:${b}`, 'joined']].sort())
    chats.push(lists[0]!.payload.chat_id)
    expect((await act(a!, 'SELECT chat.open_dm($1)', [b])).filter(e => e.event === 'list'), 'opening it again: already listed').toEqual([])
  })

  it('room kinds: tasks, announcements, settings; a rename also sends a head row, a new topic only a head row with its id', async () => {
    const [a, b] = await people(2)
    const g = await chat('group', [a!, b!])
    const tasks = await act(a!, "INSERT INTO chat.group_tasks(id,chat_id,title,status) VALUES ($1,$2,'t','todo')", [randomUUID(), g])
    expect(only(tasks, 'room').map(e => e.payload)).toEqual([expect.objectContaining({ kind: 'tasks', v: 1 })])
    // The rest of the work board is the same kind (20261212200510): the scheduler's state, an agent's state, an output;
    // a change to each, and a removal, moves the board's one version; several in one transaction send one event.
    const board = (events: Sent[]) => only(events, 'room').map(e => [e.topic, e.payload.kind, e.payload.v])
    const at = `chat:${g}`
    expect(board(await act(a!, 'INSERT INTO chat.group_scheduler_states(chat_id,queue_count) VALUES ($1,1)', [g]))).toEqual([[at, 'tasks', 2]])
    expect(board(await act(a!, 'INSERT INTO chat.group_agent_states(chat_id,agent_user_id) VALUES ($1,$2)', [g, b]))).toEqual([[at, 'tasks', 3]])
    const output = randomUUID()
    expect(board(await act(a!, "INSERT INTO chat.group_outputs(id,chat_id,name) VALUES ($1,$2,'o')", [output, g]))).toEqual([[at, 'tasks', 4]])
    expect(board(await act(a!, "UPDATE chat.group_agent_states SET last_action='x' WHERE chat_id=$1", [g]))).toEqual([[at, 'tasks', 5]])
    expect(board(await act(a!, `WITH s AS (UPDATE chat.group_scheduler_states SET paused=true WHERE chat_id=$1 RETURNING 1),
      o AS (DELETE FROM chat.group_outputs WHERE id=$2 RETURNING 1) DELETE FROM chat.group_agent_states WHERE chat_id=$1`, [g, output]))).toEqual([[at, 'tasks', 6]])
    const announcement = randomUUID()
    const notice = await act(a!, "INSERT INTO chat.group_announcements(id,chat_id,author_id,content) VALUES ($1,$2,$3,'hello')", [announcement, g, a])
    expect(only(notice, 'room').map(e => e.payload.kind)).toEqual(['announcements'])
    // A like and an unlike are the same kind (20261213222000: they failed with 42703 before).
    for (const like of ['INSERT INTO chat.group_announcement_likes(announcement_id,user_id) VALUES ($1,$2)',
      'DELETE FROM chat.group_announcement_likes WHERE announcement_id=$1 AND user_id=$2'])
      expect(only(await act(b!, like, [announcement, b]), 'room').map(e => e.payload.kind)).toEqual(['announcements'])
    const renamed = await act(a!, "UPDATE chat.chats SET name='renamed' WHERE id=$1", [g])
    expect(shape(renamed).sort()).toEqual([`room chat:chat${chats.indexOf(g)}`, `row chat:chat${chats.indexOf(g)}:head`].sort())
    expect(only(renamed, 'row')[0]!.payload).toMatchObject({ chat_id: g, head_seq: 1 })
    const source = send(g, a!)
    await act(a!, source.sql, source.values) // its summary takes head_seq 2
    const topic = randomUUID(); chats.push(topic)
    const opened = await act(a!, "INSERT INTO chat.chats(id,kind,name,creator_user_id,source_chat_id,source_message_id) VALUES ($1,'topic','t',$2,$3,$4)",
      [topic, a, g, source.id])
    expect(only(opened, 'room'), 'the topic list follows the head channel alone').toEqual([])
    expect(only(opened, 'row')[0]!.payload).toMatchObject({ chat_id: g, topic_id: topic, head_seq: 3 })
  })

  it('the list gaps: topic seats, deleting my conversation, clearing my history, a pinned message', async () => {
    const [a, b] = await people(2)
    const g = await chat('group', [a!, b!])
    const source = send(g, a!)
    await act(a!, source.sql, source.values)
    const topic = randomUUID(); chats.push(topic)
    await db.query("INSERT INTO chat.chats(id,kind,name,creator_user_id,source_chat_id,source_message_id) VALUES ($1,'topic','t',$2,$3,$4)", [topic, a, g, source.id])
    // G5: a topic's people change its line in the source group's topic list: a head row for that topic, also when
    // nobody sends a message (a seat taken, a seat left).
    const seated = await act(a!, "INSERT INTO chat.chat_members(chat_id,user_id,role) VALUES ($1,$2,'member')", [topic, b])
    expect(only(seated, 'room').map(e => [e.topic, e.payload.kind])).toEqual([[`chat:${topic}`, 'roster']])
    expect(only(seated, 'roster'), 'a topic\'s roster is its row on the source head, not a roster event').toEqual([])
    const seatRow = only(seated, 'row')
    expect(seatRow.map(e => [e.topic, e.payload.chat_id, e.payload.topic_id])).toEqual([[`chat:${g}:head`, g, topic]])
    const left = only(await act(b!, 'DELETE FROM chat.chat_members WHERE chat_id=$1 AND user_id=$2', [topic, b]), 'row')
    expect(left.map(e => [e.topic, e.payload.topic_id, e.payload.head_seq])).toEqual([[`chat:${g}:head`, topic, seatRow[0]!.payload.head_seq + 1]])
    // G7: a conversation closed for me (conversation_deleted_at: I deleted it from my list, or identity.archive_user closed a
    // removed agent's DMs) takes the row off my list with its own reason, `closed` (my seat stays and I can still read it;
    // 20261212200506); `left` is only my seat gone. Taking it back returns it.
    const gone = await act(b!, 'UPDATE chat.chat_members SET conversation_deleted_at=now() WHERE chat_id=$1 AND user_id=$2', [g, b])
    expect(only(gone, 'list').map(e => [e.topic, e.payload.kind])).toEqual([[`user:${b}`, 'closed']])
    const back = await act(b!, 'UPDATE chat.chat_members SET conversation_deleted_at=NULL WHERE chat_id=$1 AND user_id=$2', [g, b])
    // One reason, one event: coming back is one list joined on my channel, nothing else there.
    expect(back.filter(e => e.topic.startsWith('user:')).map(e => [e.event, e.topic, e.payload.kind])).toEqual([['list', `user:${b}`, 'joined']])
    // In one commit: deleted, taken back and pinned: still one event, the last reason (joined), no self beside it.
    const from = (await db.query<{ t: string }>('SELECT clock_timestamp()::text AS t')).rows[0]!.t
    await db.query('BEGIN')
    await db.query("SELECT set_config('request.jwt.claims',$1,true)", [JSON.stringify({ sub: b, role: 'authenticated' })])
    await db.query('UPDATE chat.chat_members SET conversation_deleted_at=now() WHERE chat_id=$1 AND user_id=$2', [g, b])
    await db.query('UPDATE chat.chat_members SET conversation_deleted_at=NULL, is_pinned=true WHERE chat_id=$1 AND user_id=$2', [g, b])
    await db.query('COMMIT')
    const mine = (await db.query<Sent>("SELECT topic,event,payload FROM realtime.messages WHERE inserted_at >= $1::timestamptz AND topic=$2", [from, `user:${b}`])).rows
    expect(mine.map(e => [e.event, e.payload.kind])).toEqual([['list', 'joined']])
    // Deleting one message for me (another person's, not the latest): row on my own channel only.
    const [older, latest] = [send(g, a!), send(g, a!)]
    for (const m of [older, latest]) await act(a!, m.sql, m.values)
    const mineGone = await act(b!, 'SELECT chat.delete_message($1)', [older.id])
    expect(mineGone.filter(e => e.topic.startsWith('user:') || e.event === 'row').map(e => [e.event, e.topic, e.payload.chat_id]))
      .toEqual([['row', `user:${b}`, g]])
    // G8: clearing my history hides messages for me only: one row event on my own channel, none for anyone else.
    for (const m of [send(g, a!), send(g, a!)]) await act(a!, m.sql, m.values)
    const cleared = await act(b!, 'SELECT chat.clear_messages_for_me($1)', [g])
    expect(cleared.filter(e => e.topic.startsWith('user:') || e.event === 'row').map(e => [e.event, e.topic, e.payload.chat_id]))
      .toEqual([['row', `user:${b}`, g]])
    // A pinned message is part of the room's settings.
    const pinned = await act(a!, 'UPDATE chat.chats SET pinned_message_id=$2 WHERE id=$1', [g, source.id])
    expect(only(pinned, 'room').map(e => e.payload.kind)).toEqual(['settings'])
  })

  it('view_v: deleting for me only bumps my seat once; another person\'s view and deletes for everyone do not', async () => {
    const [a, b] = await people(2)
    const g = await chat('group', [a!, b!])
    const ms = [send(g, a!), send(g, a!), send(g, a!), send(g, a!)]
    for (const m of ms) await act(a!, m.sql, m.values)
    // open_chat and my seat in list_rows carry the same number.
    const view = async (user: string) => {
      const [open] = await readAs<{ v: any }>(user, "SELECT chat.open_chat($1,0,'[]') AS v", [g])
      const [row] = await readAs<{ membership: any }>(user, 'SELECT membership FROM chat.list_rows($1)', [[g]])
      if (row) expect(String(row.membership.view_v)).toBe(String(open!.v.view_v))
      return Number(open!.v.view_v)
    }
    expect([await view(a!), await view(b!)]).toEqual([0, 0])
    // Deleted for everyone by its sender: an ev for all, nobody's own view.
    await act(a!, 'SELECT chat.delete_message($1)', [ms[0]!.id])
    expect([await view(a!), await view(b!)]).toEqual([0, 0])
    // Deleted for me only: mine, not the sender's; the one event is still my row.
    const mineGone = await act(b!, 'SELECT chat.delete_message($1)', [ms[1]!.id])
    expect(mineGone.filter(e => e.topic === `user:${b}`).map(e => e.event)).toEqual(['row'])
    expect([await view(a!), await view(b!)]).toEqual([0, 1])
    // Clearing my messages hides several at once: one bump.
    await act(b!, 'SELECT chat.clear_messages_for_me($1)', [g])
    expect([await view(a!), await view(b!)]).toEqual([0, 2])
  })

  it('G6: archiving an agent changes its groups\' roster; its direct conversation leaves the other person\'s list and comes back whole', async () => {
    const [owner, other] = await people(2)
    const agent = randomUUID(); users.push(agent)
    const device = 'channels-' + agent
    await db.query("INSERT INTO identity.gugu_devices(device_id,user_id,label,hostname,platform) VALUES ($1,$2::uuid,'t','t','darwin')", [device, owner])
    await db.query("INSERT INTO identity.users(id,type,display_name,owner_user_id,device_id) VALUES ($1,'agent','channels agent',$2,$3)", [agent, owner, device])
    const g = await chat('group', [owner!, agent]), d = await chat('dm', [other!, agent])
    const m = send(d, agent)
    await act(other!, m.sql, m.values)
    const before = (await readAs<Record<string, any>>(other!, 'SELECT * FROM chat.list_rows($1)', [[d]]))[0]!
    const archived = await act(owner!, 'UPDATE identity.users SET session_archived_at=now() WHERE id=$1', [agent])
    expect(only(archived, 'room').map(e => [e.topic, e.payload.kind])).toEqual([[`chat:${g}`, 'roster']])
    // Its own reason, `offline`: the other person's seat stays and the conversation stays readable (20261212200506).
    expect(only(archived, 'list').map(e => [e.topic, e.payload.kind, e.payload.chat_id])).toEqual([[`user:${other}`, 'offline', d]])
    const restored = await act(owner!, 'UPDATE identity.users SET session_archived_at=NULL WHERE id=$1', [agent])
    expect(only(restored, 'list').map(e => [e.topic, e.payload.kind, e.payload.chat_id])).toEqual([[`user:${other}`, 'joined', d]])
    const after = (await readAs<Record<string, any>>(other!, 'SELECT * FROM chat.list_rows($1)', [[d]]))[0]!
    expect({ preview: after.preview?.id, first_unread: after.first_unread, calls: after.calls, latest_seq: after.latest_seq })
      .toEqual({ preview: before.preview?.id, first_unread: before.first_unread, calls: before.calls, latest_seq: before.latest_seq })
    expect(after.preview?.id).toBe(m.id)
  })

  it('deleting any public message sends a head row with its seq: an older one may be unread or a call, the latest is the preview', async () => {
    const [a, b] = await people(2)
    const g = await chat('group', [a!, b!])
    const older = send(g, a!, { to: [b!] }), latest = send(g, a!)
    await act(a!, older.sql, older.values); await act(a!, latest.sql, latest.values)
    const rows = async (id: string) => only(await act(a!, 'UPDATE chat.messages SET deleted_at=now() WHERE id=$1', [id]), 'row')
      .map(e => [e.topic, e.payload.head_seq, e.payload.seq])
    expect(await rows(older.id)).toEqual([[`chat:${g}:head`, 3, 1]])
    expect(await rows(latest.id)).toEqual([[`chat:${g}:head`, 4, 2]])
    // What a client reads on that row: b's call and first unread moved off the deleted message.
    const [row] = await readAs<Record<string, any>>(b!, 'SELECT calls, first_call, first_unread FROM chat.list_rows($1)', [[g]])
    expect(row).toEqual({ calls: '0', first_call: null, first_unread: null })
  })
})
