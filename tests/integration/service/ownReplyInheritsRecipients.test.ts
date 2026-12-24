import { randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

/**
 * A reply to your own message goes where that message went (20261205210000): the write fills the reply's to_user_ids
 * from the replied message, so agent wakes and chat.message_calls follow it like written recipients.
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
    throw new Error('ownReplyInheritsRecipients requires disposable loopback PostgreSQL')
  }
  db = new PgClient({ connectionString: url })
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
  await db.query("INSERT INTO auth.users(id,email) SELECT id::uuid, id || '@own-reply.invalid' FROM unnest($1::text[]) id", [ids])
  await db.query("INSERT INTO identity.users(id,type,display_name) SELECT id,'human','own reply test' FROM unnest($1::text[]) id ON CONFLICT (id) DO NOTHING", [ids])
  users.push(...ids)
  return ids
}
async function agentOf(owner: string): Promise<string> {
  const id = randomUUID(), device = `own-reply-${randomUUID()}`
  await db.query("INSERT INTO identity.gugu_devices(device_id,user_id,label,hostname,platform) VALUES ($1,$2,'own reply','isolated','linux')", [device, owner])
  await db.query("INSERT INTO identity.users(id,type,display_name,owner_user_id,device_id) VALUES ($1,'agent','own reply agent',$2,$3)", [id, owner, device])
  users.push(id); devices.push(device)
  return id
}
async function group(members: string[], active: string[] = []): Promise<string> {
  const id = randomUUID()
  await db.query("INSERT INTO chat.chats(id,kind,name,creator_user_id) VALUES ($1,'group','own reply test',$2)", [id, members[0]])
  await db.query(`INSERT INTO chat.chat_members(chat_id,user_id,role,listen_mode)
    SELECT $1,u,CASE WHEN u=$2 THEN 'owner' ELSE 'member' END,CASE WHEN u=ANY($4::text[]) THEN 'active' ELSE 'passive' END
      FROM unnest($3::text[]) u`, [id, members[0], members, active])
  chats.push(id)
  return id
}
async function send(c: string, sender: string, opts: { to?: string[]; whisper?: boolean; reply?: string } = {}): Promise<string> {
  const id = randomUUID()
  await db.query(`INSERT INTO chat.messages(id,chat_id,sender_user_id,content,content_type,to_user_ids,is_whisper,reply_to_message_id)
    VALUES ($1,$2,$3,'own reply','text',$4,$5,$6)`, [id, c, sender, opts.to ?? null, opts.whisper ?? false, opts.reply ?? null])
  return id
}
async function recipients(message: string): Promise<string[] | null> {
  const to = (await db.query<{ to_user_ids: string[] | null }>('SELECT to_user_ids FROM chat.messages WHERE id=$1', [message])).rows[0]!.to_user_ids
  return to && [...to].sort()
}
async function called(message: string): Promise<string[]> {
  return (await db.query<{ user_id: string }>('SELECT user_id FROM chat.message_calls WHERE message_id=$1 ORDER BY user_id', [message])).rows.map(r => r.user_id)
}
async function woken(message: string): Promise<string[]> {
  return (await db.query<{ agent_user_id: string }>('SELECT agent_user_id FROM chat.message_agent_wakes WHERE message_id=$1 ORDER BY agent_user_id', [message])).rows.map(r => r.agent_user_id)
}
const sorted = (ids: string[]) => [...ids].sort()

describe('a reply to your own message', () => {
  it('goes to the people and agents the replied message named', async () => {
    const [me, b, c] = await people(3)
    const agent = await agentOf(c!)
    const g = await group([me!, b!, c!, agent])
    const ask = await send(g, me!, { to: [b!, agent] })
    const followUp = await send(g, me!, { reply: ask })
    expect(await recipients(followUp)).toEqual(sorted([b!, agent]))
    expect(await called(followUp)).toEqual([b!])
    expect(await woken(followUp)).toEqual([agent])
  })

  it('goes to the author the replied message answered, through a chain of own replies', async () => {
    const [me, b] = await people(2)
    const g = await group([me!, b!])
    const theirs = await send(g, b!)
    const answer = await send(g, me!, { reply: theirs })
    const more = await send(g, me!, { reply: answer })
    const evenMore = await send(g, me!, { reply: more })
    expect(await recipients(more)).toEqual([b!])
    expect(await recipients(evenMore)).toEqual([b!])
    expect(await called(evenMore)).toEqual([b!])
  })

  it('calls everyone again when the replied message called everyone', async () => {
    const [me, b] = await people(2)
    const g = await group([me!, b!])
    const all = await send(g, me!, { to: ['*'] })
    expect(await recipients(await send(g, me!, { reply: all }))).toEqual(['*'])
  })

  it('follows an undirected message as undirected: active agents get it, nobody is named', async () => {
    const [me, b] = await people(2)
    const listener = await agentOf(b!)
    const g = await group([me!, b!, listener], [listener])
    const plain = await send(g, me!)
    const followUp = await send(g, me!, { reply: plain })
    expect(await recipients(followUp)).toBeNull()
    expect(await woken(plain)).toEqual([listener])
    expect(await woken(followUp)).toEqual([listener])
  })

  it('keeps the recipients the sender gave, and adds none', async () => {
    const [me, b, c] = await people(3)
    const g = await group([me!, b!, c!])
    const ask = await send(g, me!, { to: [b!] })
    const redirected = await send(g, me!, { reply: ask, to: [c!] })
    expect(await recipients(redirected)).toEqual([c!])
    expect(await called(redirected)).toEqual([c!])
  })

  it('leaves out people who can no longer be addressed here, without refusing the message', async () => {
    const [me, b, c] = await people(3)
    const g = await group([me!, b!, c!])
    const ask = await send(g, me!, { to: [b!, c!] })
    await db.query('DELETE FROM chat.chat_members WHERE chat_id=$1 AND user_id=$2', [g, c])
    expect(await recipients(await send(g, me!, { reply: ask }))).toEqual([b!])
  })

  it('does not inherit from a whisper, and a whisper reply is unchanged', async () => {
    const [me, b, c] = await people(3)
    const g = await group([me!, b!, c!])
    const secret = await send(g, me!, { whisper: true, to: [b!] })
    expect(await recipients(await send(g, me!, { reply: secret }))).toBeNull()
    const ask = await send(g, me!, { to: [b!] })
    expect(await recipients(await send(g, me!, { reply: ask, whisper: true, to: [c!] }))).toEqual([c!])
  })

  it('is the same rule for an agent replying to its own message, and its own owner is not called by inheritance', async () => {
    const [owner, b] = await people(2)
    const agent = await agentOf(owner!)
    const g = await group([owner!, b!, agent])
    const report = await send(g, agent, { to: [b!] })
    expect(await recipients(await send(g, agent, { reply: report }))).toEqual([b!])
    const ownersAsk = await send(g, owner!)
    const answer = await send(g, agent, { reply: ownersAsk })
    expect(await called(answer), 'an agent answering its owner does not call the owner').toEqual([])
    // Its answer named no one, so a reply to it inherits no one: the agent is refused until it says whom ([] for no one).
    await expect(send(g, agent, { reply: answer })).rejects.toMatchObject({ code: '22023', hint: 'recipients_required' })
    expect(await recipients(await send(g, agent, { reply: answer, to: [] }))).toEqual([])
  })

  it('inherits only when no list was given: an explicit empty list stays empty and calls and wakes no one', async () => {
    const [owner, b] = await people(2)
    const agent = await agentOf(owner!)
    const listener = await agentOf(b!)
    const g = await group([owner!, b!, agent, listener], [listener])
    const report = await send(g, agent, { to: [b!, listener] })
    const closing = await send(g, agent, { reply: report, to: [] })
    expect(await recipients(closing)).toEqual([])
    expect(await called(closing)).toEqual([])
    expect(await woken(closing)).toEqual([])
    const unset = await send(g, agent, { reply: report })
    expect(await recipients(unset)).toEqual(sorted([b!, listener]))
    expect(await called(unset)).toEqual([b!])
    expect(await woken(unset)).toEqual([listener])
  })

  it('leaves a reply to someone else alone', async () => {
    const [me, b, c] = await people(3)
    const g = await group([me!, b!, c!])
    const theirs = await send(g, b!, { to: [c!] })
    const reply = await send(g, me!, { reply: theirs })
    expect(await recipients(reply)).toBeNull()
    expect(await called(reply)).toEqual([b!])
  })
})

type Preview = { directed: boolean; everyone: boolean; everyoneAccepted: boolean; recipientIds: string[] }
async function preview(groupId: string, person: string, to: string[] | null, reply: string | null): Promise<Preview> {
  await db.query('BEGIN')
  try {
    await db.query("SELECT set_config('request.jwt.claim.sub', $1, true)", [person])
    await db.query('SET LOCAL ROLE authenticated')
    return (await db.query<{ result: Preview }>('SELECT chat.preview_message_notifications($1,$2,$3) AS result',
      [groupId, to, reply])).rows[0]!.result
  } finally {
    await db.query('ROLLBACK')
  }
}

describe('the composer previews a real group send', () => {
  it('predicts the recorded recipients for an inherited address, an explicit replacement, and ordinary listening', async () => {
    const [me, peer] = await people(2)
    const named = await agentOf(peer!), listener = await agentOf(peer!)
    const g = await group([me!, peer!, named, listener], [listener])
    const mine = await send(g, me!, { to: [named, peer!] })
    const plain = await send(g, me!)
    const theirs = await send(g, peer!)
    const answered = await send(g, me!, { reply: theirs })
    for (const route of [
      { reply: mine, to: null, expected: [peer!, named] },
      { reply: mine, to: [listener], expected: [listener] },
      { reply: mine, to: [], expected: [] }, // '{}' is no one (20261220120000)
      { reply: plain, to: null, expected: [listener] },
      { reply: answered, to: null, expected: [peer!] },
      { reply: theirs, to: [named], expected: [peer!, named] },
    ]) {
      const before = await preview(g, me!, route.to, route.reply)
      const id = await send(g, me!, { reply: route.reply, to: route.to ?? undefined })
      expect(before.recipientIds).toEqual(sorted(route.expected))
      expect(before.recipientIds).toEqual(sorted([...await woken(id), ...await called(id)]))
    }
    await db.query("UPDATE chat.chat_members SET notification_level='none' WHERE chat_id=$1 AND user_id=$2", [g, named])
    const all = await preview(g, me!, ['*'], null)
    expect(all).toMatchObject({ everyone: true, everyoneAccepted: false, recipientIds: sorted([peer!, listener]) })
    const id = await send(g, me!, { to: ['*'] })
    expect(await woken(id)).toEqual([listener])
  })
  it('previews a source-group mention before the send joins the agent to the topic', async () => {
    const [me, peer] = await people(2)
    const agent = await agentOf(peer!)
    const source = await group([me!, peer!, agent])
    const anchor = await send(source, me!)
    const topic = randomUUID()
    await db.query(`INSERT INTO chat.chats(id,kind,name,creator_user_id,source_chat_id,source_message_id)
      VALUES ($1,'topic','preview topic',$2,$3,$4)`, [topic, me, source, anchor])
    chats.push(topic)
    await db.query("INSERT INTO chat.chat_members(chat_id,user_id,role) VALUES ($1,$2,'owner')", [topic, me])
    const before = await preview(topic, peer!, [agent], null)
    expect(before.recipientIds).toEqual([agent])
    expect((await db.query('SELECT 1 FROM chat.chat_members WHERE chat_id=$1 AND user_id=$2', [topic, agent])).rows).toEqual([])
    const written = await send(topic, peer!, { to: [agent] })
    expect(await woken(written)).toEqual(before.recipientIds)
  })
  it('matches an agent sender for ordinary sends, explicit mentions and replies to its owner', async () => {
    const [owner, peer] = await people(2)
    const sender = await agentOf(owner!), listener = await agentOf(peer!)
    const g = await group([owner!, peer!, sender, listener], [listener])
    const question = await send(g, owner!)
    for (const { to, reply, expected } of [
      { to: [], reply: null, expected: [] }, // an agent's non-reply must give recipients (20261220120000)
      { to: [listener], reply: null, expected: [listener] },
      { to: null, reply: question, expected: [] },
      { to: [owner!], reply: question, expected: [owner!] },
    ]) {
      const before = await preview(g, sender, to, reply)
      const written = await send(g, sender, { to: to ?? undefined, reply: reply ?? undefined })
      expect(sorted([...await woken(written), ...await called(written)])).toEqual(expected)
      expect(before.recipientIds).toEqual(expected)
    }
  })
  it('previews only readable replies in the requested group', async () => {
    const [me, peer, other] = await people(3)
    const g = await group([me!, peer!])
    const elsewhere = await group([peer!, other!])
    const hidden = await send(elsewhere, peer!)
    await expect(preview(g, other!, null, null)).rejects.toThrow('Conversation unavailable')
    await expect(preview(g, me!, null, hidden)).rejects.toThrow('Reply unavailable')
  })
})
