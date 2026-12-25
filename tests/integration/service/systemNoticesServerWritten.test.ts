import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { rewindLaterReleases } from '../../support/opsRollback'

// 20261225140000_system_notices_server_written: the server writes system notices and their text stays; an agent's failed
// reply is the one its host writes. Webhooks, group bots and every notice the server writes keep their own suites. Each
// case owns a transaction on a disposable loopback database.
const RELEASE = '20261225140000_system_notices_server_written'
const REASONS = ['fiveHourQuota', 'weeklyQuota', 'monthlyQuota', 'creditsQuota', 'quota', 'rateLimited', 'modelUnavailable', 'authentication',
  'network', 'timeout', 'generic', 'notAdmitted', 'undelivered', 'appUnavailable', 'outcomeUnknown', 'deliveryRejected']
const SERVER_ONLY = { code: '42501', message: 'System notices are written by the server', hint: 'system_notice_server_only' }
const KEEPS_TEXT = { code: '42501', message: 'A system notice keeps the text it was written with', hint: 'system_notice_server_only' }

let db: pg.Client
beforeAll(async () => {
  const url = new URL(process.env.GUGU_INTEGRATION_DATABASE_URL ?? '')
  if (!['postgres:', 'postgresql:'].includes(url.protocol) || !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)) {
    throw new Error('systemNoticesServerWritten requires disposable loopback PostgreSQL')
  }
  db = new pg.Client({ connectionString: url.href })
  await db.connect()
})
afterAll(async () => { await db?.end() })

type Room = { owner: string; peer: string; agent: string; group: string }
async function fixture(body: (room: Room) => Promise<void>) {
  await db.query('BEGIN')
  try {
    const room: Room = { owner: randomUUID(), peer: randomUUID(), agent: randomUUID(), group: randomUUID() }
    for (const id of [room.owner, room.peer]) {
      await db.query("INSERT INTO auth.users(id,aud,role,email) VALUES ($1,'authenticated','authenticated',$2)", [id, `${id}@notices.example.invalid`])
    }
    const device = 'notices-' + randomUUID()
    await db.query("INSERT INTO identity.gugu_devices(device_id,user_id,label,hostname,platform) VALUES ($1,$2,'t','t','linux')", [device, room.owner])
    await db.query("INSERT INTO identity.users(id,type,display_name,owner_user_id,device_id) VALUES ($1,'agent','Helper',$2,$3)", [room.agent, room.owner, device])
    await db.query("INSERT INTO chat.chats(id,kind,name,creator_user_id) VALUES ($1,'group','Notices',$2)", [room.group, room.owner])
    await db.query("INSERT INTO chat.chat_members(chat_id,user_id,role) VALUES ($1,$2,'owner'),($1,$3,'member'),($1,$4,'member')",
      [room.group, room.owner, room.peer, room.agent])
    await body(room)
  } finally { await db.query('ROLLBACK') }
}

/** As `user` through the client role. A refusal undoes only this call. */
async function as<T extends pg.QueryResultRow>(user: string, sql: string, params: unknown[] = []) {
  await db.query('SAVEPOINT as_user')
  try {
    await db.query("SELECT set_config('request.jwt.claims',$1,true)", [JSON.stringify({ sub: user, role: 'authenticated' })])
    await db.query('SET LOCAL ROLE authenticated')
    const { rows } = await db.query<T>(sql, params)
    await db.query('RESET ROLE')
    await db.query('RELEASE SAVEPOINT as_user')
    return rows
  } catch (error) {
    await db.query('ROLLBACK TO SAVEPOINT as_user')
    await db.query('RELEASE SAVEPOINT as_user')
    throw error
  }
}

const insert = (user: string, row: { id?: string; chat: string; sender: string | null; type?: string; marker?: string | null }) => as(user,
  `INSERT INTO chat.messages(id,chat_id,sender_user_id,content,content_type,client_message_id,to_user_ids) VALUES ($1,$2,$3,'words',$4,$5,'{}')`,
  [row.id ?? randomUUID(), row.chat, row.sender, row.type ?? 'system', row.marker ?? null])
const failure = (room: Room, reason: string, id = randomUUID()) =>
  insert(room.owner, { id, chat: room.group, sender: room.agent, marker: `turn-failure:${id}:${reason}` })
const stored = async (id: string) => (await db.query('SELECT content, content_type FROM chat.messages WHERE id=$1', [id])).rows[0]
/** A topic opened without a source message: its notice in the group is the opener's own message. */
async function openedTopic(room: Room, name = 'Plans') {
  const [topic] = await as<{ chat_id: string }>(room.owner, 'SELECT chat_id FROM chat.create_topic($1,NULL,$2)', [room.group, name])
  return (await db.query<{ id: string; sender_user_id: string; content: string }>(
    'SELECT id, sender_user_id, content FROM chat.messages WHERE chat_id=$1 AND client_message_id=$2', [room.group, 'topic-opened:' + topic!.chat_id])).rows[0]!
}

describe('system notices are written by the server', () => {
  it('a signed-in user writes none, as themselves or as their agent, by the table or by either send function', () => fixture(async room => {
    for (const sender of [room.owner, room.agent]) {
      for (const marker of [null, 'topic-opened:' + randomUUID(), 'migration-placeholder:x']) {
        await expect(insert(room.owner, { chat: room.group, sender, marker })).rejects.toMatchObject(SERVER_ONLY)
      }
      for (const send of ['send_message_idempotent', 'send_message_with_overlays']) {
        await expect(as(room.owner, `SELECT * FROM chat.${send}($1,$2,$3,'{}','words','system',NULL,NULL,false,false)`, [randomUUID(), room.group, sender]))
          .rejects.toMatchObject(SERVER_ONLY)
      }
    }
    await expect(insert(room.owner, { chat: room.group, sender: null })).rejects.toMatchObject({ code: '42501' })
    expect((await db.query("SELECT 1 FROM chat.messages WHERE chat_id=$1 AND content='words'", [room.group])).rows).toEqual([])
  }))

  it('a person and an agent send ordinary messages as before', () => fixture(async room => {
    for (const sender of [room.owner, room.agent]) {
      await insert(room.owner, { chat: room.group, sender, type: 'text' })
      const id = randomUUID()
      await as(room.owner, "SELECT * FROM chat.send_message_idempotent($1,$2,$3,'{}','words','text',NULL,NULL,false,false)", [id, room.group, sender])
      expect(await stored(id)).toEqual({ content: 'words', content_type: 'text' })
    }
  }))

  it.each(REASONS)('an agent\'s failed reply is written by its host: %s', reason => fixture(async room => {
    const id = randomUUID()
    await failure(room, reason, id)
    expect(await stored(id)).toEqual({ content: 'words', content_type: 'system' })
  }))

  it('a failed reply names this message, a known reason and an agent of the caller', () => fixture(async room => {
    const id = randomUUID()
    for (const marker of [`turn-failure:${id}`, `turn-failure:${id}:`, `turn-failure:${id}:later`, `turn-failure:${id}:quota:x`, `turn-failure:${randomUUID()}:quota`]) {
      await expect(insert(room.owner, { id, chat: room.group, sender: room.agent, marker }), marker).rejects.toMatchObject(SERVER_ONLY)
    }
    const marker = `turn-failure:${id}:quota`
    await expect(insert(room.owner, { id, chat: room.group, sender: room.owner, marker })).rejects.toMatchObject(SERVER_ONLY)
    await expect(insert(room.peer, { id, chat: room.group, sender: room.agent, marker })).rejects.toMatchObject({ code: '42501' })
  }))
})

describe('a system notice keeps its text', () => {
  it('its sender cannot change it; an ordinary message can still be edited', () => fixture(async room => {
    const notice = await openedTopic(room)
    expect(notice.sender_user_id).toBe(room.owner)
    const edit = "UPDATE chat.messages SET content='other words', edited_at=now() WHERE id=$1 RETURNING id"
    await expect(as(room.owner, edit, [notice.id])).rejects.toMatchObject(KEEPS_TEXT)
    expect(await stored(notice.id)).toEqual({ content: notice.content, content_type: 'system' })
    const mine = randomUUID()
    await insert(room.owner, { id: mine, chat: room.group, sender: room.owner, type: 'text' })
    expect(await as(room.owner, edit, [mine])).toEqual([{ id: mine }])
  }))

  it('it can still be deleted for oneself', () => fixture(async room => {
    const notice = await openedTopic(room)
    await as(room.owner, 'UPDATE chat.messages SET deleted_for_user_ids=$2::jsonb WHERE id=$1', [notice.id, JSON.stringify([room.owner])])
    expect((await db.query('SELECT deleted_for_user_ids d FROM chat.messages WHERE id=$1', [notice.id])).rows).toEqual([{ d: [room.owner] }])
  }))
})

it('an agent\'s failed reply stays as an ordinary message when its owner\'s account is erased', () => fixture(async room => {
  const [failed, said] = [randomUUID(), randomUUID()]
  await failure(room, 'network', failed)
  await insert(room.owner, { id: said, chat: room.group, sender: room.agent, type: 'text' })
  const row = async (id: string) => (await db.query('SELECT content, content_type, sender_user_id, seq, client_message_id FROM chat.messages WHERE id=$1', [id])).rows[0]
  const [before, beforeSaid] = [await row(failed), await row(said)]
  expect(before).toMatchObject({ content_type: 'system', sender_user_id: room.agent })
  await db.query('SELECT identity.erase_human_account($1)', [room.owner])
  expect(await row(failed)).toEqual({ ...before, content_type: 'text', sender_user_id: null })
  expect(await row(said)).toEqual({ ...beforeSaid, sender_user_id: null })
}))

it('a host retrying across the install says each failed reply once; the rollback puts both functions back', () => fixture(async room => {
  const functions = async () => (await db.query(`SELECT pg_get_functiondef(p.oid) d, p.proacl::text acl FROM pg_proc p
    WHERE p.oid IN ('chat.messages_take_annotations()'::regprocedure, 'chat_private.guard_human_dm_message()'::regprocedure) ORDER BY 1`)).rows
  const installed = await functions()
  await rewindLaterReleases(db, { through: 'rollback-system-notices-server-written.sql' })
  const before = await functions()
  expect(before.map(row => row.acl)).toEqual(installed.map(row => row.acl))
  const [said, unsaid] = [randomUUID(), randomUUID()]
  await failure(room, 'network', said)
  await db.query(readFileSync(new URL(`../../../supabase/migrations/${RELEASE}.sql`, import.meta.url), 'utf8'))
  expect(await functions()).toEqual(installed)
  await expect(failure(room, 'network', said), 'the client takes this as already said').rejects.toMatchObject({ code: '23505' })
  await failure(room, 'network', unsaid)
  expect(await stored(unsaid)).toEqual({ content: 'words', content_type: 'system' })
}))
