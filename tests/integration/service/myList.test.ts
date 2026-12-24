import { randomUUID } from 'node:crypto'
import pg from 'pg'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'

/**
 * chat.my_list (20261212200503): one read of every conversation in my list. Its rows are list_rows' rows in the list
 * read's shape, so every cell here compares the two row by row: the visibility of a preview (whisper between others,
 * deleted for me, held-delivery notice), unread and calls, which conversations are listed at all (watched topic,
 * closed DM, my archived agent's DM), the DM peer and aliases. This comparison stays until list_rows is retired: both
 * reads take their rules from the same functions (20261212200501), and this is what proves it.
 */
let db: pg.Client
beforeAll(async () => {
  const url = new URL(process.env.GUGU_INTEGRATION_DATABASE_URL ?? '')
  if (!['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)) throw new Error('myList requires disposable loopback PostgreSQL')
  db = new pg.Client({ connectionString: url.href })
  await db.connect()
})
beforeEach(async () => { await db.query('BEGIN'); await db.query("SET LOCAL statement_timeout='20s'") })
afterEach(async () => { await db.query('ROLLBACK') })
afterAll(async () => { await db?.end() })

type Json = Record<string, unknown>
async function people(n: number): Promise<string[]> {
  const ids = Array.from({ length: n }, () => randomUUID())
  await db.query("INSERT INTO auth.users(id,email) SELECT id::uuid, id || '@my-list.invalid' FROM unnest($1::text[]) id", [ids])
  await db.query("INSERT INTO identity.users(id,type,display_name) SELECT id,'human','my list ' || left(id,4) FROM unnest($1::text[]) id ON CONFLICT (id) DO NOTHING", [ids])
  return ids
}
async function agentOf(owner: string): Promise<string> {
  const id = randomUUID(), device = `my-list-${randomUUID()}`
  await db.query("INSERT INTO identity.gugu_devices(device_id,user_id,label,hostname,platform) VALUES ($1,$2,'my list','isolated','linux')", [device, owner])
  await db.query("INSERT INTO identity.users(id,type,display_name,owner_user_id,device_id) VALUES ($1,'agent','my list agent',$2,$3)", [id, owner, device])
  return id
}
async function chat(kind: 'group' | 'dm', members: string[]): Promise<string> {
  const id = randomUUID()
  // Two people's direct conversation needs their friendship first: a seat taken without it is closed (closed_direct_seats).
  if (kind === 'dm') await db.query('INSERT INTO identity.friendships(user_a_id,user_b_id) VALUES (LEAST($1::text,$2::text),GREATEST($1::text,$2::text)) ON CONFLICT DO NOTHING', [members[0], members[1]])
  await db.query("INSERT INTO chat.chats(id,kind,name,creator_user_id) VALUES ($1,$2,$3,$4)", [id, kind, kind === 'group' ? 'my list group' : null, members[0]])
  await db.query("INSERT INTO chat.chat_members(chat_id,user_id,role,listen_mode,inbox_published_at) SELECT $1,u,CASE WHEN u=$2 THEN 'owner' ELSE 'member' END,'passive',now() FROM unnest($3::text[]) u", [id, members[0], members])
  // A direct conversation is published to its members' lists when it is first opened; publish it here.
  if (kind === 'dm') await db.query('UPDATE chat.chat_members SET inbox_published_at=now() WHERE chat_id=$1', [id])
  return id
}
async function topic(group: string, from: string, members: string[]): Promise<string> {
  const id = randomUUID()
  await db.query("INSERT INTO chat.chats(id,kind,name,creator_user_id,source_chat_id,source_message_id) VALUES ($1,'topic','my list topic',$2,$3,$4)", [id, members[0], group, from])
  await db.query("INSERT INTO chat.chat_members(chat_id,user_id,role,listen_mode,inbox_published_at) SELECT $1,u,CASE WHEN u=$2 THEN 'owner' ELSE 'member' END,'passive',now() FROM unnest($3::text[]) u", [id, members[0], members])
  return id
}
async function send(c: string, sender: string, opts: { to?: string[]; whisper?: boolean; content_type?: string; client?: string; content?: string } = {}): Promise<string> {
  const id = randomUUID()
  await db.query(`INSERT INTO chat.messages(id,chat_id,sender_user_id,content,content_type,to_user_ids,is_whisper,client_message_id)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`, [id, c, sender, opts.content ?? 'my list ' + id.slice(0, 4), opts.content_type ?? 'text',
    opts.to ?? null, opts.whisper ?? false, opts.client === undefined ? id : opts.client.replace('<id>', id)])
  return id
}
async function as<T>(user: string, sql: string, args: unknown[] = [], extra: Json = {}): Promise<T[]> {
  await db.query("SELECT set_config('request.jwt.claims',$1,true)", [JSON.stringify({ sub: user, role: 'authenticated', ...extra })])
  await db.query('SET LOCAL ROLE authenticated')
  // On failure the caller rolls back to its savepoint, which also undoes the role.
  const rows = (await db.query(sql, args)).rows as T[]
  await db.query('RESET ROLE')
  return rows
}
async function myList(user: string, ids: string[] | null = null): Promise<{ rows: Json[]; people: Json[]; complete: boolean; personal_state_observed_revision: string }> {
  return (await as<{ v: never }>(user, 'SELECT chat.my_list($1) v', [ids]))[0]!.v
}
/** list_rows' rows for every conversation of mine, in the list read's shape (the contract's transformation). */
async function listRowsAsListRead(user: string): Promise<Json[]> {
  const rows = await as<{ r: Json }>(user, 'SELECT to_jsonb(r) r FROM chat.list_rows(NULL,NULL,200) r')
  const floor = (await db.query('SELECT v FROM gugu_install.list_version_floor')).rows[0].v
  const out: Json[] = []
  for (const { r } of rows) {
    const c = r.chat as Json, m = r.membership as Json, preview = r.preview as Json | null, call = r.latest_call as Json | null
    const peer = c.kind === 'dm'
      ? (await as<{ user_id: string }>(user, 'SELECT user_id FROM chat.list_conversation_memberships(ARRAY[$1]) WHERE user_id<>$2', [c.id, user]))[0]?.user_id
      : undefined
    const alias = async (kind: string, target: unknown) => (await db.query('SELECT alias FROM identity.contact_overrides WHERE owner_user_id=$1 AND target_kind=$2 AND target_id=$3', [user, kind, target])).rows[0]?.alias
    // A message object drops its chat_id (the row's id) and its null fields, except sender_user_id (null: a system notice).
    const strip = (o: Json | null) => {
      if (!o) return undefined
      const { chat_id: _, ...rest } = o
      return Object.fromEntries(Object.entries(rest).filter(([k, v]) => v !== null || k === 'sender_user_id'))
    }
    const row: Json = {
      id: c.id, kind: c.kind, status: c.status, public_id: c.public_id, name: c.name, avatar_url: c.avatar_url, created_at: c.created_at,
      source_chat_id: c.source_chat_id, next_message_seq: c.next_message_seq, pinned_message_id: c.pinned_message_id, peer_user_id: peer,
      role: m.role, notification_level: m.notification_level, is_pinned: m.is_pinned, last_read_seq: m.last_read_seq, version: m.version,
      settings_version: (await db.query('SELECT settings_version FROM chat.chat_members WHERE chat_id=$1 AND user_id=$2', [c.id, user])).rows[0]?.settings_version,
      // A seat stays at the installation floor until its first numbered event.
      list_v: String((await db.query('SELECT v FROM chat_private.list_row_versions WHERE chat_id=$1 AND user_id=$2', [c.id, user])).rows[0]?.v ?? floor),
      native_personal_activity_at: m.native_personal_activity_at, native_personal_activity_revision: m.native_personal_activity_revision,
      preview: strip(preview), latest_seq: r.latest_seq, head_seq: r.head_seq,
      settings_v: c.kind === 'group' ? (await db.query('SELECT settings_v::int AS v FROM chat.chat_event_heads WHERE chat_id=$1', [c.id])).rows[0]?.v : undefined, first_unread: r.first_unread, calls: r.calls, first_call: r.first_call,
      latest_call: call && call.message_id !== preview?.id ? strip(call) : undefined,
      latest_call_is_preview: call && call.message_id === preview?.id ? true : undefined,
      peer_alias: peer ? await alias('contact', peer) : undefined, alias: c.kind === 'group' ? await alias('group', c.id) : undefined,
    }
    // A direct conversation whose peer the client cannot see was never drawn (assembleChat); my_list does not answer it.
    if (c.kind === 'dm' && !peer) continue
    out.push(Object.fromEntries(Object.entries(row).filter(([, v]) => v !== null && v !== undefined)))
  }
  return out
}
const ids = (rows: Json[]) => rows.map(r => r.id)

describe('chat.my_list', () => {
  it('answers list_rows\' rows, row by row, across the preview and listing rules', async () => {
    const [me, b, c] = await people(3)
    const g = await chat('group', [me!, b!, c!])
    // preview cases, each in its own group: the newest message is ...
    const whisperG = await chat('group', [me!, b!, c!])
    const whisperBase = await send(whisperG, b!)
    await send(whisperG, b!, { whisper: true, to: [c!] })                       // ... a whisper between two others
    const deletedG = await chat('group', [me!, b!])
    await send(deletedG, b!)
    const deleted = await send(deletedG, b!)
    await db.query("UPDATE chat.messages SET deleted_for_user_ids = jsonb_build_array($1::text) WHERE id=$2", [me, deleted]) // ... deleted for me
    const pendingG = await chat('group', [me!, b!])
    await send(pendingG, b!)
    await send(pendingG, b!, { content_type: 'system', client: 'turn-failure:<id>:notAdmitted' })     // ... a held-delivery notice
    const callG = await chat('group', [me!, b!])
    await send(callG, b!, { to: [me!] })                                                            // ... a call: the preview itself
    const olderCallG = await chat('group', [me!, b!])
    await send(olderCallG, b!, { to: [me!] })
    await send(olderCallG, b!)                                                                      // ... newer than the call
    // listing cases: a topic I only watch (no seat), a DM closed for me, my archived agent's DM
    const watched = await topic(g, await send(g, b!), [b!, c!])
    await send(watched, b!)
    const peerAgent = await agentOf(b!)
    const closed = await chat('dm', [me!, peerAgent])
    await send(closed, peerAgent)
    await db.query('UPDATE chat.chat_members SET conversation_deleted_at=now() WHERE chat_id=$1 AND user_id=$2', [closed, me])
    const mine = await agentOf(me!)
    const archived = await chat('dm', [me!, mine])
    await send(archived, mine)
    await db.query('UPDATE identity.users SET session_archived_at=now() WHERE id=$1', [mine])
    // DMs whose peer I cannot see: the person was removed; someone else's agent was removed (DM not closed)
    const [gonePerson] = await people(1)
    const goneDm = await chat('dm', [me!, gonePerson!])
    await send(goneDm, gonePerson!)
    await db.query('UPDATE identity.users SET removed_at=now() WHERE id=$1', [gonePerson])
    const otherAgent = await agentOf(c!)
    const agentDm = await chat('dm', [me!, otherAgent])
    await send(agentDm, otherAgent)
    await db.query('UPDATE identity.users SET removed_at=now() WHERE id=$1', [otherAgent])
    // a system notice is the newest message: its preview keeps sender_user_id null
    const noticeG = await chat('group', [me!, b!])
    await db.query("INSERT INTO chat.messages(id,chat_id,sender_user_id,content,content_type) VALUES ($1,$2,NULL,'joined','system')", [randomUUID(), noticeG])
    // a live DM with an alias, a group with an alias
    const dm = await chat('dm', [me!, b!])
    await send(dm, b!)
    await db.query("INSERT INTO identity.contact_overrides(owner_user_id,contact_user_id,alias,created_at,updated_at,target_kind) VALUES ($1,$2,'Bee',now(),now(),'contact')", [me, b])
    await db.query("INSERT INTO identity.contact_overrides(owner_user_id,group_chat_id,alias,created_at,updated_at,target_kind) VALUES ($1,$2,'My group',now(),now(),'group')", [me, g])

    const want = await listRowsAsListRead(me!)
    const got = await myList(me!)
    expect(got.complete).toBe(true)
    expect(got.rows).toEqual(want)
    // The cells really exercise what they name.
    const byId = new Map(got.rows.map(r => [r.id, r]))
    expect((byId.get(whisperG)!.preview as Json).id).toBe(whisperBase)
    expect((byId.get(deletedG)!.preview as Json).id).not.toBe(deleted)
    expect(byId.get(callG)!.latest_call_is_preview).toBe(true)
    expect(byId.get(callG)!.latest_call).toBeUndefined()
    expect(byId.get(olderCallG)!.latest_call).toMatchObject({ seq: expect.any(Number) })
    expect(byId.has(watched) || byId.has(closed) || byId.has(archived)).toBe(false)
    expect(byId.has(goneDm), 'a DM with a removed person has no row').toBe(false)
    expect(byId.has(agentDm), 'a DM with someone else\'s removed agent has no row').toBe(false)
    expect((await as<{ n: string }>(me!, 'SELECT count(*) n FROM chat.list_rows(NULL,NULL,200) r WHERE (r.chat->>\'id\') = ANY($1)', [[goneDm, agentDm]]))[0]!.n).toBe('2')
    expect(byId.get(noticeG)!.preview).toHaveProperty('sender_user_id', null)
    expect(byId.get(dm)).toMatchObject({ peer_user_id: b, peer_alias: 'Bee' })
    expect(byId.get(g)).toMatchObject({ alias: 'My group', head_seq: expect.any(Number) })
    expect(got.people).toEqual([expect.objectContaining({ id: b, display_name: expect.any(String), type: 'human' })])
    expect(got.personal_state_observed_revision).toMatch(/^\d+$/)
  })

  it('reads by id the same rows, and answers nothing for a conversation not in my list', async () => {
    const [me, b] = await people(2)
    const g = await chat('group', [me!, b!])
    await send(g, b!)
    const dm = await chat('dm', [me!, b!])
    await send(dm, b!)
    const other = await chat('group', [b!])
    const whole = await myList(me!)
    const some = await myList(me!, [dm, other])
    expect(ids(whole.rows).sort()).toEqual([g, dm].sort())
    expect(some.rows).toEqual(whole.rows.filter(r => r.id === dm))
    expect(some.people.map(p => p.id)).toEqual([b])
    await db.query('SAVEPOINT many')
    await expect(myList(me!, Array.from({ length: 201 }, () => randomUUID()))).rejects.toMatchObject({ code: '22023' })
    await db.query('ROLLBACK TO SAVEPOINT many')
  })

  it('reads my own seat only, however large the group', async () => {
    const [me, ...others] = await people(40)
    const g = await chat('group', [others[0]!, me!, ...others.slice(1)])
    await db.query("UPDATE chat.chat_members SET is_pinned=true, notification_level='important' WHERE chat_id=$1 AND user_id=$2", [g, me])
    const got = await myList(me!)
    expect(got.rows).toHaveLength(1)
    expect(got.rows[0]).toMatchObject({ role: 'member', is_pinned: true, notification_level: 'important' })
    expect(got.people).toEqual([])
    expect(ids(got.rows)).toEqual(ids(await listRowsAsListRead(me!)))
  })

  it('does not impose an extension session policy on the whole list by default', async () => {
    const [me] = await people(1)
    const [row] = await as<{ answer: { complete: boolean } }>(me!, 'SELECT chat.my_list(NULL) answer', [],
      { app_metadata: { gugu_account_kind: 'extension_kind' } })
    expect(row!.answer.complete).toBe(true)
  })

  it('refuses a caller who is not live', async () => {
    const [me] = await people(1)
    await db.query('UPDATE identity.users SET removed_at=now() WHERE id=$1', [me])
    await db.query('SAVEPOINT live')
    await expect(myList(me!)).rejects.toMatchObject({ code: '42501' })
    await db.query('ROLLBACK TO SAVEPOINT live')
  })

  // The client moves its account-log cursor straight to the revision my_list returns and reads the log only after it.
  // That holds only because the revision and the rows come from one snapshot: a STABLE function, and every function it
  // calls, reads with the snapshot of the calling query, while a VOLATILE one takes a fresh snapshot per statement (my_list
  // reads the rows first and the revision last). sync_since reads the head and its page the same way.
  it('reads the account revision and the rows in one snapshot', async () => {
    const reads = ['chat.my_list(text[])', 'chat_private.my_list_answer(text,text[])', 'chat_private.list_lines(text,text[])',
      'chat_private.list_seats_of(text,text[])', 'chat_private.list_details_of(text,text[])',
      'chat_private.member_seat_visible(text,text)', 'chat.sync_since(bigint,integer)']
    const { rows } = await db.query('SELECT f, p.provolatile FROM unnest($1::text[]) f JOIN pg_proc p ON p.oid = f::regprocedure', [reads])
    expect(Object.fromEntries(rows.map(r => [r.f, r.provolatile]))).toEqual(Object.fromEntries(reads.map(f => [f, 's'])))
  })
})

describe('the list rules shared by list_rows and my_list (20261212200501)', () => {
  it('inlines the preview and unread helpers into the reads that call them', async () => {
    const plan = async (sql: string) => (await db.query(`EXPLAIN (VERBOSE, COSTS OFF) ${sql}`)).rows.map(r => r['QUERY PLAN']).join('\n')
    // A call left in the plan is a function that was not inlined.
    expect(await plan('SELECT chat_private.list_message_preview(m) FROM chat.messages m LIMIT 1')).not.toMatch(/list_message_preview|message_preview|is_pending_delivery/)
    expect(await plan('SELECT chat_private.is_public_list_message(m) FROM chat.messages m LIMIT 1')).not.toMatch(/is_public_list_message|is_pending_delivery/)
    expect(await plan("SELECT * FROM chat.chat_members s, chat_private.unread_call_facts(s.chat_id, s.user_id, s.last_read_seq) f LIMIT 1")).not.toMatch(/unread_call_facts/)
  })

  // Once inlined, constant arguments are folded at plan time, inside CASE branches too: any expression in these bodies
  // that raises for some input would raise before its guard runs. Literals and PL/pgSQL variables are both constants.
  it('does not raise for constant arguments of any shape', async () => {
    const one = async (sql: string) => (await db.query(sql)).rows[0]
    for (const [content, type, preview] of [
      ['{bad', 'widget', '[Widget]'], ['null', 'widget', '[Widget]'], ['"text"', 'widget', '[Widget]'], ['[]', 'widget', '[Widget]'],
      ['{"text":5}', 'widget', '[Widget]'], ['{"text":""}', 'widget', '[Widget]'], ['{"text":"hi"}', 'widget', 'hi'],
      ['[附件] ', 'attachment', '[附件] '], ['[附件] (x)', 'attachment', '(x)'], ['[附件] a (b) (c)', 'attachment', 'a (b)'],
      ['[附件] x\n[URL] y', 'attachment', 'x'], ['plain', 'attachment', 'plain'], ['', 'text', ''],
    ] as const) {
      const literal = (v: string) => `'${v.replace(/'/g, "''")}'`
      expect(await one(`SELECT chat.message_preview(E${literal(content)}, ${literal(type)}) AS p`)).toEqual({ p: preview })
    }
    expect(await one("SELECT chat.message_preview(NULL, 'widget') AS a, chat.message_preview(NULL, 'attachment') AS b, chat.message_preview(NULL, NULL) AS c"))
      .toEqual({ a: '[Widget]', b: '', c: '' })
    expect(await one("SELECT chat.is_pending_delivery(NULL, NULL, NULL, NULL) AS a, chat.is_pending_delivery('m', 'system', 'u', 'turn-failure:m:undelivered') AS b"))
      .toEqual({ a: false, b: true })
    // Row arguments as PL/pgSQL variables: each statement gets a custom plan with the row folded in.
    await db.query(`DO $$
      DECLARE m chat.messages;
      BEGIN
        FOREACH m.content_type IN ARRAY ARRAY['widget', 'attachment', 'text', 'system', NULL] LOOP
          FOREACH m.content IN ARRAY ARRAY['{bad', '[附件] ', 'gugu-widget://x', NULL] LOOP
            PERFORM chat_private.list_message_preview(m), chat_private.is_public_list_message(m);
            m.is_whisper := false; m.retracted_at := now();
            PERFORM chat_private.list_message_preview(m), chat_private.is_public_list_message(m);
            m.retracted_at := NULL;
          END LOOP;
        END LOOP;
      END $$`)
    expect(await one("SELECT * FROM chat_private.unread_call_facts('no-such-chat', 'no-such-user', 0)"))
      .toEqual({ calls: '0', latest_seq: null, first_call_seq: null, latest_call_seq: null })
    expect(await one("SELECT * FROM chat_private.unread_call_facts(NULL, NULL, NULL)"))
      .toEqual({ calls: '0', latest_seq: null, first_call_seq: null, latest_call_seq: null })
    const [me, b] = await people(2)
    const g = await chat('group', [me!, b!])
    await send(g, b!, { to: [me!] })
    const read = (await one(`SELECT last_read_seq FROM chat.chat_members WHERE chat_id='${g}' AND user_id='${me}'`)).last_read_seq
    expect((await one(`SELECT * FROM chat_private.unread_call_facts('${g}', '${me}', ${read})`)).calls).toBe('1')
    await db.query('UPDATE chat_private.personal_list_calls SET read_seq=read_seq+5 WHERE chat_id=$1 AND user_id=$2', [g, me])
    await db.query('SAVEPOINT drift')
    await expect(db.query(`SELECT * FROM chat_private.unread_call_facts('${g}', '${me}', ${read})`)).rejects.toThrow(/personal_list_calls of .* is at read position/)
    await db.query('ROLLBACK TO SAVEPOINT drift')
  })

  it('still fails loudly when the personal call counter is not at the seat\'s read position', async () => {
    const [me, b] = await people(2)
    const g = await chat('group', [me!, b!])
    await send(g, b!, { to: [me!] })
    const counted = (await db.query('SELECT count(*)::int n FROM chat_private.personal_list_calls WHERE chat_id=$1 AND user_id=$2', [g, me])).rows[0].n
    expect(counted).toBe(1)
    await db.query('UPDATE chat_private.personal_list_calls SET read_seq=read_seq+5 WHERE chat_id=$1 AND user_id=$2', [g, me])
    await db.query('SAVEPOINT drift')
    await expect(myList(me!)).rejects.toThrow(/personal_list_calls of .* is at read position/)
    await db.query('ROLLBACK TO SAVEPOINT drift')
    await db.query('SAVEPOINT drift')
    await expect(as(me!, 'SELECT * FROM chat.list_attention(NULL)')).rejects.toThrow(/personal_list_calls of .* is at read position/)
    await db.query('ROLLBACK TO SAVEPOINT drift')
  })
})
