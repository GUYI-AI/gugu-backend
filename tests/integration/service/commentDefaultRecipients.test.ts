import { createHash, randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

/**
 * A comment on a file that names no one goes to the file's last agent editor and the active agents
 * (20261219140000): the write fills to_user_ids from chat_private.default_recipients, and the composer's preview asks
 * the same function with the annotations it is about to send.
 * And whom an unaddressed message wakes (20261220120000): NULL is "not addressed", '{}' is "no one", for every sender;
 * an agent's group or topic message the wake rule counts as undirected (no reply, or a reply that found no one) must say which.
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
    throw new Error('commentDefaultRecipients requires disposable loopback PostgreSQL')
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
  await db.query("INSERT INTO auth.users(id,email) SELECT id::uuid, id || '@comment-default.invalid' FROM unnest($1::text[]) id", [ids])
  await db.query("INSERT INTO identity.users(id,type,display_name) SELECT id,'human','comment default test' FROM unnest($1::text[]) id ON CONFLICT (id) DO NOTHING", [ids])
  users.push(...ids)
  return ids
}
async function agentOf(owner: string): Promise<string> {
  const id = randomUUID(), device = `comment-default-${randomUUID()}`
  await db.query("INSERT INTO identity.gugu_devices(device_id,user_id,label,hostname,platform) VALUES ($1,$2,'comment default','isolated','linux')", [device, owner])
  await db.query("INSERT INTO identity.users(id,type,display_name,owner_user_id,device_id) VALUES ($1,'agent','comment default agent',$2,$3)", [id, owner, device])
  users.push(id); devices.push(device)
  return id
}
async function topicOf(g: string, opener: string): Promise<string> {
  const anchor = await send(g, opener), id = randomUUID()
  await db.query("INSERT INTO chat.chats(id,kind,name,creator_user_id,source_chat_id,source_message_id) VALUES ($1,'topic','comment default topic',$2,$3,$4)", [id, opener, g, anchor])
  await db.query("INSERT INTO chat.chat_members(chat_id,user_id,role) VALUES ($1,$2,'owner')", [id, opener])
  chats.push(id)
  return id
}
async function group(members: string[], active: string[] = []): Promise<string> {
  const id = randomUUID()
  await db.query("INSERT INTO chat.chats(id,kind,name,creator_user_id) VALUES ($1,'group','comment default test',$2)", [id, members[0]])
  await db.query(`INSERT INTO chat.chat_members(chat_id,user_id,role,listen_mode)
    SELECT $1,u,CASE WHEN u=$2 THEN 'owner' ELSE 'member' END,CASE WHEN u=ANY($4::text[]) THEN 'active' ELSE 'passive' END
      FROM unnest($3::text[]) u`, [id, members[0], members, active])
  chats.push(id)
  return id
}
/** A folder document made by `made`, then its content changed by each of `changes` in turn. */
async function file(c: string, made: string, ...changes: string[]): Promise<string> {
  const id = randomUUID()
  await db.query(`INSERT INTO chat.workspace_items(id,chat_id,kind,filename,content_type,inline_text,created_by)
    VALUES ($1,$2,'document',$3,'text/markdown','v0',$4)`, [id, c, `c-${id.slice(0, 8)}.md`, made])
  for (const [i, by] of changes.entries()) {
    await db.query('UPDATE chat.workspace_items SET inline_text=$2, updated_by=$3 WHERE id=$1', [id, `v${i + 1}`, by])
  }
  return id
}
const comment = (item: string | null) => [{ number: 1, target: 'notes.md', comment: 'fix this', promptText: 'fix this',
  ...(item ? { fileItemId: item } : {}) }]
async function send(c: string, sender: string, opts: { to?: string[]; reply?: string; on?: (string | null)[]; bound?: boolean } = {}): Promise<string> {
  const id = randomUUID()
  const annotations = opts.on ? opts.on.flatMap(comment).map((a, i) => ({ ...a, number: i + 1 })) : null
  await db.query('BEGIN')
  if (opts.bound) await db.query('SELECT chat.message_annotations_bind($1,$2::jsonb)', [id, JSON.stringify(annotations)])
  await db.query(`INSERT INTO chat.messages(id,chat_id,sender_user_id,content,content_type,to_user_ids,reply_to_message_id,annotations)
    VALUES ($1,$2,$3,'see comments','text',$4,$5,$6::jsonb)`,
    [id, c, sender, opts.to ?? null, opts.reply ?? null, opts.bound || !annotations ? null : JSON.stringify(annotations)])
  await db.query('COMMIT')
  return id
}
async function recipients(message: string): Promise<string[] | null> {
  const to = (await db.query<{ to_user_ids: string[] | null }>('SELECT to_user_ids FROM chat.messages WHERE id=$1', [message])).rows[0]!.to_user_ids
  return to && [...to].sort()
}
async function woken(message: string): Promise<string[]> {
  return (await db.query<{ agent_user_id: string }>('SELECT agent_user_id FROM chat.message_agent_wakes WHERE message_id=$1 ORDER BY agent_user_id', [message])).rows.map(r => r.agent_user_id)
}
type Preview = { directed: boolean; recipientIds: string[] }
/** The preview of a draft carrying a comment on each of `items` (none when null), as the composer sends it. */
async function preview(c: string, person: string, to: string[] | null, items: (string | null)[] | null): Promise<Preview> {
  const annotations = items ? items.flatMap(comment).map((a, i) => ({ ...a, number: i + 1 })) : null
  await db.query('BEGIN')
  try {
    await db.query("SELECT set_config('request.jwt.claim.sub', $1, true)", [person])
    await db.query('SET LOCAL ROLE authenticated')
    return (await db.query<{ result: Preview }>('SELECT chat.preview_message_notifications($1,$2,NULL,$3::jsonb) AS result',
      [c, to, annotations && JSON.stringify(annotations)])).rows[0]!.result
  } finally {
    await db.query('ROLLBACK')
  }
}
const sorted = (ids: string[]) => [...ids].sort()
const refusal = 'Name the members you need a response from in to_user_ids; to just inform without waking anyone, pass [].'

type Committed = { id: string; to: string[] | null; woken: string[] }
/** One file sent through chat.attachment_send's commit (attachment_commit), as `caller` signed in, from `sender`. */
async function commitFile(c: string, caller: string, sender: string, opts: { annotations?: unknown[]; to?: string[] }): Promise<Committed> {
  await db.query('BEGIN')
  try {
    const key = `staging/${caller}/${randomUUID()}`
    await db.query('SET LOCAL ROLE service_role')
    await db.query("SELECT * FROM chat.file_blob_register($1,$2,$3,32,'text/plain',NULL,NULL)",
      [caller, key, createHash('sha256').update(key).digest('hex')])
    await db.query('RESET ROLE')
    await db.query('SET LOCAL ROLE authenticated')
    await db.query("SELECT set_config('request.jwt.claims',$1,true)", [JSON.stringify({ sub: caller, role: 'authenticated' })])
    const sent = (await db.query<{ id: string; to_user_ids: string[] | null }>('SELECT id, to_user_ids FROM chat.attachment_send($1::jsonb)',
      [JSON.stringify([{ op: 'commit', p_staging_key: key, p_message_id: randomUUID(), p_chat_id: c, p_sender_user_id: sender,
        p_file_name: 'shot.txt', ...(opts.annotations ? { p_annotations: opts.annotations } : {}),
        ...(opts.to ? { p_to_user_ids: opts.to } : {}) }])])).rows[0]!
    await db.query('RESET ROLE')
    const result = { id: sent.id, to: sent.to_user_ids && sorted(sent.to_user_ids), woken: await woken(sent.id) }
    await db.query('COMMIT')
    return result
  } catch (error) {
    await db.query('ROLLBACK')
    throw error
  }
}
/** A sent file forwarded through chat.attachment_send's forward (attachment_forward), with no recipients given. */
async function forwardFile(c: string, caller: string, source: string): Promise<Omit<Committed, 'id'>> {
  await db.query('BEGIN')
  try {
    await db.query('SET LOCAL ROLE authenticated')
    await db.query("SELECT set_config('request.jwt.claims',$1,true)", [JSON.stringify({ sub: caller, role: 'authenticated' })])
    const sent = (await db.query<{ id: string; to_user_ids: string[] | null }>('SELECT id, to_user_ids FROM chat.attachment_send($1::jsonb)',
      [JSON.stringify([{ op: 'forward', p_source_message_id: source, p_message_id: randomUUID(), p_chat_id: c, p_sender_user_id: caller }])])).rows[0]!
    await db.query('RESET ROLE')
    const result = { to: sent.to_user_ids && sorted(sent.to_user_ids), woken: await woken(sent.id) }
    await db.query('COMMIT')
    return result
  } catch (error) {
    await db.query('ROLLBACK')
    throw error
  }
}

describe('a comment on a file that names no one', () => {
  it('goes to the last agent that edited the file and the active agents, and the preview says the same', async () => {
    const [me, b] = await people(2)
    const writer = await agentOf(b!), listener = await agentOf(b!), other = await agentOf(b!)
    const g = await group([me!, b!, writer, listener, other], [listener])
    const item = await file(g, other, writer)
    const sent = await send(g, me!, { on: [item] })
    expect(await recipients(sent)).toEqual(sorted([writer, listener]))
    expect(await woken(sent)).toEqual(sorted([writer, listener]))
    const shown = await preview(g, me!, null, [item])
    expect(shown.directed).toBe(true)
    expect(sorted(shown.recipientIds)).toEqual(sorted([writer, listener]))
  })

  it('reads the comments a send bound before its row took them', async () => {
    const [me] = await people(1)
    const writer = await agentOf(me!)
    const g = await group([me!, writer])
    const item = await file(g, me!, writer)
    const sent = await send(g, me!, { on: [item], bound: true })
    expect(await recipients(sent)).toEqual([writer])
    const row = (await db.query<{ annotations: unknown[] }>('SELECT annotations FROM chat.messages WHERE id=$1', [sent])).rows[0]!
    expect(row.annotations).toHaveLength(1)
  })

  it('a comment on somebody’s message goes to its author and the active agents, and the preview says the same', async () => {
    const [owner, author] = await people(2)
    const active = await agentOf(owner!)
    const g = await group([owner!, author!, active], [active])
    const theirs = await send(g, author!), mine = await send(g, owner!)
    const on = (message: string) => [{ number: 1, target: 'author', comment: 'why', promptText: 'why',
      source: { kind: 'chat', chatId: g, messageId: message, excerpt: 'see comments' } }]
    const write = async (message: string) => {
      const id = randomUUID()
      await db.query(`INSERT INTO chat.messages(id,chat_id,sender_user_id,content,content_type,annotations)
        VALUES ($1,$2,$3,'see comments','text',$4::jsonb)`, [id, g, owner, JSON.stringify(on(message))])
      return id
    }
    const sent = await write(theirs)
    expect(await recipients(sent)).toEqual(sorted([author!, active]))
    expect(await woken(sent)).toEqual([active])
    await db.query('BEGIN')
    try {
      await db.query("SELECT set_config('request.jwt.claim.sub', $1, true)", [owner])
      await db.query('SET LOCAL ROLE authenticated')
      const shown = (await db.query<{ result: Preview }>('SELECT chat.preview_message_notifications($1,NULL,NULL,$2::jsonb) AS result',
        [g, JSON.stringify(on(theirs))])).rows[0]!.result
      expect(shown.directed).toBe(true)
      expect(sorted(shown.recipientIds)).toEqual(sorted([author!, active]))
    } finally { await db.query('ROLLBACK') }
    // A message the sender can no longer read names nobody, and its author is not told to the preview either.
    await db.query('UPDATE chat.messages SET deleted_at=now() WHERE id=$1', [theirs])
    expect(await recipients(await write(theirs))).toBeNull()
    // A comment on one's own message calls nobody.
    expect(await recipients(await write(mine))).toBeNull()
  })

  it('goes to every commented file’s agent once', async () => {
    const [me] = await people(1)
    const one = await agentOf(me!), two = await agentOf(me!)
    const g = await group([me!, one, two])
    const a = await file(g, one), b = await file(g, me!, two), c = await file(g, two, one)
    expect(await recipients(await send(g, me!, { on: [a, b, c] }))).toEqual(sorted([one, two]))
  })

  it('stays undirected when no agent edited the file, or the comment is on a computer’s path', async () => {
    const [me, b] = await people(2)
    const listener = await agentOf(b!)
    const g = await group([me!, b!, listener], [listener])
    const human = await send(g, me!, { on: [await file(g, me!, b!)] })
    expect(await recipients(human)).toBeNull()
    expect(await woken(human)).toEqual([listener])
    expect(await recipients(await send(g, me!, { on: [null] }))).toBeNull()
    const shown = await preview(g, me!, null, [await file(g, b!)])
    expect(shown.directed).toBe(false)
  })

  it('goes to the agent that changed the file last when a person changed it after', async () => {
    const [me, b] = await people(2)
    const maker = await agentOf(b!), writer = await agentOf(b!)
    const g = await group([me!, b!, maker, writer])
    expect(await recipients(await send(g, me!, { on: [await file(g, maker, writer, me!)] }))).toEqual([writer])
    expect(await recipients(await send(g, me!, { on: [await file(g, maker, me!)] }))).toEqual([maker])
  })

  it('is not moved by a change that leaves the content as it was', async () => {
    const [me] = await people(1)
    const writer = await agentOf(me!), other = await agentOf(me!)
    const g = await group([me!, writer, other])
    const item = await file(g, me!, writer)
    await db.query("UPDATE chat.workspace_items SET filename='renamed.md', updated_by=$2 WHERE id=$1", [item, other])
    expect(await recipients(await send(g, me!, { on: [item] }))).toEqual([writer])
  })

  it('goes only to whom the sender named', async () => {
    const [me, b] = await people(2)
    const writer = await agentOf(b!), listener = await agentOf(b!)
    const g = await group([me!, b!, writer, listener], [listener])
    const item = await file(g, writer)
    const named = await send(g, me!, { on: [item], to: [b!] })
    expect(await recipients(named)).toEqual([b!])
    expect(await woken(named)).toEqual([])
    expect((await preview(g, me!, [b!], [item])).recipientIds).toEqual([b!])
  })

  it('does not send the last editor its own comment, nor to an agent no longer here', async () => {
    const [me] = await people(1)
    const first = await agentOf(me!), second = await agentOf(me!), gone = await agentOf(me!)
    const g = await group([me!, first, second, gone])
    // No default for its own file, so the agent must say whom it wakes (20261220120000).
    await expect(send(g, second, { on: [await file(g, first, second)] })).rejects.toThrow(refusal)
    await db.query('ROLLBACK')
    const left = await file(g, gone)
    await db.query('DELETE FROM chat.chat_members WHERE chat_id=$1 AND user_id=$2', [g, gone])
    expect(await recipients(await send(g, me!, { on: [left] }))).toBeNull()
  })

  it('names no one for a file of another conversation, also in the preview', async () => {
    const [me] = await people(1)
    const writer = await agentOf(me!)
    const g = await group([me!, writer]), elsewhere = await group([me!, writer])
    const item = await file(elsewhere, writer)
    expect(await recipients(await send(g, me!, { on: [item] }))).toBeNull()
    expect((await preview(g, me!, null, [item])).directed).toBe(false)
  })

  it('in a topic, goes to the agent that edited the file in its group, and the preview says the same', async () => {
    const [me] = await people(1)
    const writer = await agentOf(me!)
    const g = await group([me!, writer])
    const item = await file(g, me!, writer)
    const t = await topicOf(g, me!)
    const sent = await send(t, me!, { on: [item] })
    expect(await recipients(sent)).toEqual([writer])
    expect(await woken(sent)).toEqual([writer])
    expect((await preview(t, me!, null, [item])).recipientIds).toEqual([writer])
  })

  // 20261220120000: one default whoever sends it, so an agent's comment also goes to the other active agents.
  it('from an active agent, goes to the file’s agent and the other active agents, not back to the sender', async () => {
    const [me] = await people(1)
    const writer = await agentOf(me!), listener = await agentOf(me!), other = await agentOf(me!)
    const g = await group([me!, writer, listener, other], [listener, other])
    const item = await file(g, me!, writer)
    const sent = await send(g, listener, { on: [item] })
    expect(await recipients(sent)).toEqual(sorted([writer, other]))
    expect(await woken(sent)).toEqual(sorted([writer, other]))
    expect(sorted((await preview(g, listener, null, [item])).recipientIds)).toEqual(sorted([writer, other]))
  })

  it('from an agent, wakes the file’s agent once, and that agent must say whom its comment back on the file wakes', async () => {
    const [me] = await people(1)
    const asker = await agentOf(me!), writer = await agentOf(me!)
    const g = await group([me!, asker, writer])
    const item = await file(g, me!, writer)
    const sent = await send(g, asker, { on: [item] })
    expect(await recipients(sent)).toEqual([writer])
    expect(await woken(sent)).toEqual([writer])
    await expect(send(g, writer, { on: [item] })).rejects.toThrow(refusal)
    await db.query('ROLLBACK')
    const back = await send(g, writer, { on: [item], to: [] })
    expect(await recipients(back)).toEqual([])
    expect(await woken(back)).toEqual([])
  })

  it('reads a file id in capitals as the same file', async () => {
    const [me] = await people(1)
    const writer = await agentOf(me!)
    const g = await group([me!, writer])
    const item = await file(g, me!, writer)
    expect(await recipients(await send(g, me!, { on: [item.toUpperCase()] }))).toEqual([writer])
    expect((await preview(g, me!, null, [item.toUpperCase()])).recipientIds).toEqual([writer])
  })

  it('takes the annotations into the row after the locks and before the default is chosen', async () => {
    // tgtype bit 2 = BEFORE, bit 4 = INSERT; such triggers fire in name order.
    const { rows } = await db.query<{ tgname: string }>(`SELECT tgname FROM pg_trigger
      WHERE tgrelid='chat.messages'::regclass AND NOT tgisinternal AND tgtype & 2 = 2 AND tgtype & 4 = 4 ORDER BY tgname COLLATE "C"`)
    expect(rows.map(r => r.tgname).slice(0, 5)).toEqual(['messages_a_lock_agent_devices', 'messages_a_lock_line',
      'messages_a_read_annotations', 'messages_a_recipient_default', 'messages_a_recipient_membership'])
  })

  // 20261219130000: the file writers pass "no recipients given" through as NULL, so a file send with comments gets the
  // same default; attachment_commit binds its annotations, which reach the row before the default is chosen.
  it('a file sent with comments on a folder file and no @ goes to the same default, and the preview says the same', async () => {
    const [me, b] = await people(2)
    const writer = await agentOf(b!), listener = await agentOf(b!), bystander = await agentOf(b!)
    const g = await group([me!, b!, writer, listener, bystander], [listener])
    const item = await file(g, bystander, writer, me!)
    const annotations = comment(item)
    const shown = await preview(g, me!, null, [item])
    const sent = await commitFile(g, me!, me!, { annotations })
    expect(shown.directed).toBe(true)
    expect(sorted(shown.recipientIds)).toEqual(sorted([writer, listener]))
    expect(sent.to).toEqual(sorted([writer, listener]))
    expect(sent.woken).toEqual(sorted([writer, listener]))
  })

  it('a file sent with no comments and no @ is not directed: it wakes the active agents', async () => {
    const [me, b] = await people(2)
    const writer = await agentOf(b!), listener = await agentOf(b!)
    const g = await group([me!, b!, writer, listener], [listener])
    await file(g, writer)
    const sent = await commitFile(g, me!, me!, {})
    expect(sent.to).toBeNull()
    expect(sent.woken).toEqual([listener])
    expect((await preview(g, me!, null, null)).directed).toBe(false)
  })

  // 20261220120000: attachment_forward no longer reads "not given" as '{}' itself. It patches the body 20261220090000
  // writes, so with both installed a forward with no @ still says NULL.
  it('a file forwarded with no @ goes where a sent one goes: the active agents', async () => {
    const [me] = await people(1)
    const listener = await agentOf(me!), other = await agentOf(me!)
    const from = await group([me!, other]), to = await group([me!, listener], [listener])
    const source = await commitFile(from, me!, me!, { to: [] })
    expect(await forwardFile(to, me!, source.id)).toEqual({ to: null, woken: [listener] })
  })

  it('keeps the reply rule for a reply, without the file’s agent', async () => {
    const [me, b] = await people(2)
    const writer = await agentOf(b!)
    const g = await group([me!, b!, writer])
    const ask = await send(g, me!, { to: [b!] })
    const item = await file(g, writer)
    expect(await recipients(await send(g, me!, { reply: ask, on: [item] }))).toEqual([b!])
    const theirs = await send(g, b!)
    expect(await recipients(await send(g, me!, { reply: theirs, on: [item] }))).toBeNull()
  })
})

// 20261220120000: to_user_ids NULL is "not addressed" (the default, else the active agents), '{}' is "no one", for every
// sender; an agent's group or topic message the wake rule counts as undirected must say which.
describe('an agent says whom it wakes', () => {
  async function insertAs(c: string, sender: string, fields: { to?: string[] | null; reply?: string; type?: string; client?: string }): Promise<string> {
    const id = randomUUID()
    await db.query('BEGIN')
    try {
      await db.query(`INSERT INTO chat.messages(id,chat_id,sender_user_id,content,content_type,to_user_ids,reply_to_message_id,client_message_id)
        VALUES ($1,$2,$3,'hello',$4,$5,$6,$7)`, [id, c, sender, fields.type ?? 'text', fields.to ?? null, fields.reply ?? null, fields.client ?? null])
      await db.query('COMMIT')
    } catch (error) {
      await db.query('ROLLBACK')
      throw error
    }
    return id
  }
  const rows = async (c: string) => Number((await db.query<{ n: string }>('SELECT count(*) AS n FROM chat.messages WHERE chat_id=$1', [c])).rows[0]!.n)

  it('refuses an agent’s message that is not a reply and gives no recipients, in a group and in a topic, and writes nothing', async () => {
    const [me] = await people(1)
    const speaker = await agentOf(me!), listener = await agentOf(me!)
    const g = await group([me!, speaker, listener], [speaker, listener])
    const before = await rows(g)
    await expect(insertAs(g, speaker, {})).rejects.toMatchObject({ message: refusal, code: '22023', hint: 'recipients_required' })
    expect(await rows(g)).toBe(before)
    const t = await topicOf(g, me!)
    await db.query("INSERT INTO chat.chat_members(chat_id,user_id,role,listen_mode) VALUES ($1,$2,'member','active')", [t, speaker])
    await expect(insertAs(t, speaker, {})).rejects.toThrow(refusal)
  })

  it('refuses an agent’s file sent with no recipients and no reply', async () => {
    const [me] = await people(1)
    const speaker = await agentOf(me!), listener = await agentOf(me!)
    const g = await group([me!, speaker, listener], [listener])
    await expect(commitFile(g, me!, speaker, {})).rejects.toThrow(refusal)
    expect(await commitFile(g, me!, speaker, { to: [] })).toMatchObject({ to: [], woken: [] })
  })

  it('stores an agent’s [] as no one and wakes no one, also the active agents', async () => {
    const [me] = await people(1)
    const speaker = await agentOf(me!), listener = await agentOf(me!)
    const g = await group([me!, speaker, listener], [speaker, listener])
    const sent = await insertAs(g, speaker, { to: [] })
    expect(await recipients(sent)).toEqual([])
    expect(await woken(sent)).toEqual([])
  })

  it('lets an agent’s reply give no recipients: it goes to whom the reply rule says', async () => {
    const [me] = await people(1)
    const asker = await agentOf(me!), answerer = await agentOf(me!), listener = await agentOf(me!)
    const g = await group([me!, asker, answerer, listener], [listener])
    const ask = await insertAs(g, asker, { to: [answerer] })
    const answer = await insertAs(g, answerer, { reply: ask })
    expect(await woken(answer)).toEqual([asker])
    const followUp = await insertAs(g, asker, { reply: ask })
    expect(await recipients(followUp)).toEqual([answerer])
    expect(await woken(followUp)).toEqual([answerer])
  })

  // The refusal asks the wake rule's "directed" (chat_private.message_is_directed): a reply that found no one is no more
  // directed than a message that is no reply. Else two agents replying each to its own last message wake each other.
  it('refuses an agent’s reply that found no one: to its own [] or old unaddressed message, a line with no sender, a deleted one', async () => {
    const [me] = await people(1)
    const speaker = await agentOf(me!), listener = await agentOf(me!)
    const g = await group([me!, speaker, listener], [speaker, listener])
    const none = await insertAs(g, speaker, { to: [] })
    // An agent's unaddressed message written before 20261220120000.
    const old = await insertAs(g, speaker, { to: [] })
    await db.query('UPDATE chat.messages SET to_user_ids = NULL WHERE id = $1', [old])
    const notice = randomUUID()
    await db.query("INSERT INTO chat.messages(id,chat_id,sender_user_id,content,content_type) VALUES ($1,$2,NULL,'joined','system')", [notice, g])
    const gone = await insertAs(g, me!, { to: [] })
    await db.query('UPDATE chat.messages SET deleted_at = now() WHERE id = $1', [gone])
    const before = await rows(g)
    for (const reply of [none, old, notice, gone]) {
      await expect(insertAs(g, speaker, { reply })).rejects.toMatchObject({ message: refusal, code: '22023', hint: 'recipients_required' })
    }
    expect(await rows(g)).toBe(before)
    // Saying whom it wakes goes through; a person's reply that found no one is unchanged (the active agents).
    expect(await woken(await insertAs(g, speaker, { reply: none, to: [] }))).toEqual([])
    expect(await woken(await insertAs(g, me!, { reply: gone }))).toEqual(sorted([speaker, listener]))
  })

  it('keeps a person’s NULL as before (the active agents), and a person’s [] wakes no one, also in the preview', async () => {
    const [me] = await people(1)
    const listener = await agentOf(me!), quiet = await agentOf(me!)
    const g = await group([me!, listener, quiet], [listener])
    const open = await insertAs(g, me!, {})
    expect(await recipients(open)).toBeNull()
    expect(await woken(open)).toEqual([listener])
    expect((await preview(g, me!, null, null)).directed).toBe(false)
    const none = await insertAs(g, me!, { to: [] })
    expect(await recipients(none)).toEqual([])
    expect(await woken(none)).toEqual([])
    const shown = await preview(g, me!, [], null)
    expect(shown.directed).toBe(true)
    expect(shown.recipientIds).toEqual([])
  })

  it('two active agents cannot wake each other without naming each other', async () => {
    const [me] = await people(1)
    const a = await agentOf(me!), b = await agentOf(me!)
    const g = await group([me!, a, b], [a, b])
    const opening = await insertAs(g, me!, {})
    expect(await woken(opening)).toEqual(sorted([a, b]))
    // Each answer that is not a reply: NULL is refused, [] wakes no one; only a name wakes, and only that name.
    await expect(insertAs(g, a, {})).rejects.toThrow(refusal)
    expect(await woken(await insertAs(g, a, { to: [] }))).toEqual([])
    expect(await woken(await insertAs(g, b, { to: [] }))).toEqual([])
    expect(await woken(await insertAs(g, a, { to: [b] }))).toEqual([b])
    const wakes = Number((await db.query<{ n: string }>(`SELECT count(*) AS n FROM chat.message_agent_wakes w
      JOIN chat.messages m ON m.id = w.message_id WHERE m.chat_id = $1 AND m.sender_user_id = ANY($2::text[])`, [g, [a, b]])).rows[0]!.n)
    expect(wakes).toBe(1)
  })

  it('does not refuse an agent’s rows that wake no one anyway, nor its messages in a private chat', async () => {
    const [me] = await people(1)
    const speaker = await agentOf(me!), listener = await agentOf(me!)
    const g = await group([me!, speaker, listener], [listener])
    expect(await woken(await insertAs(g, speaker, { type: 'card' }))).toEqual([])
    const failure = await insertAs(g, speaker, { type: 'system', client: `turn-failure:${randomUUID()}` })
    expect(await recipients(failure)).toBeNull()
    expect(await woken(failure)).toEqual([])
    const dm = randomUUID()
    await db.query("INSERT INTO chat.chats(id,kind,name,creator_user_id) VALUES ($1,'dm',NULL,$2)", [dm, me])
    await db.query("INSERT INTO chat.chat_members(chat_id,user_id,role) VALUES ($1,$2,'member'),($1,$3,'member')", [dm, me, speaker])
    chats.push(dm)
    expect(await recipients(await insertAs(dm, speaker, {}))).toBeNull()
  })

  it('writes the notice of a topic an agent opens as addressed to no one', async () => {
    const [me] = await people(1)
    const opener = await agentOf(me!), listener = await agentOf(me!)
    const g = await group([me!, opener, listener], [listener])
    const anchor = await insertAs(g, me!, { to: [] })
    await db.query('BEGIN')
    let topic: string
    try {
      await db.query('SET LOCAL ROLE authenticated')
      await db.query("SELECT set_config('request.jwt.claims',$1,true)", [JSON.stringify({ sub: me, role: 'authenticated' })])
      topic = (await db.query<{ chat_id: string }>("SELECT chat_id FROM chat.create_topic($1,$2,'agent opens',NULL,$3)", [g, anchor, opener])).rows[0]!.chat_id
      await db.query('RESET ROLE')
      await db.query('COMMIT')
    } catch (error) {
      await db.query('ROLLBACK')
      throw error
    }
    chats.push(topic)
    const notice = (await db.query<{ id: string; to_user_ids: string[] | null }>('SELECT id, to_user_ids FROM chat.messages WHERE chat_id=$1 AND client_message_id=$2',
      [g, `topic-opened:${topic}`])).rows[0]!
    expect(notice.to_user_ids).toEqual([])
    expect(await woken(notice.id)).toEqual([])
  })

  // 20261219188000 opens a topic without a source and writes its opening line for a person too: that line wakes no one.
  it('writes the notice of a topic a person opens without a source as addressed to no one', async () => {
    const [me] = await people(1)
    const listener = await agentOf(me!)
    const g = await group([me!, listener], [listener])
    await db.query('BEGIN')
    let topic: string
    try {
      await db.query('SET LOCAL ROLE authenticated')
      await db.query("SELECT set_config('request.jwt.claims',$1,true)", [JSON.stringify({ sub: me, role: 'authenticated' })])
      topic = (await db.query<{ chat_id: string }>("SELECT chat_id FROM chat.create_topic($1,NULL,'no source',NULL,NULL)", [g])).rows[0]!.chat_id
      await db.query('RESET ROLE')
      await db.query('COMMIT')
    } catch (error) {
      await db.query('ROLLBACK')
      throw error
    }
    chats.push(topic)
    const notice = (await db.query<{ id: string; to_user_ids: string[] | null }>('SELECT id, to_user_ids FROM chat.messages WHERE chat_id=$1 AND client_message_id=$2',
      [g, `topic-opened:${topic}`])).rows[0]!
    expect(notice.to_user_ids).toEqual([])
    expect(await woken(notice.id)).toEqual([])
  })
})
