import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { rewindLaterReleases } from '../../support/opsRollback'

// 20261219182500_close_message_retraction: nobody can retract a message any more, the messages retracted before it
// are deleted, so no reader gives their words, and no role can write a message that is retracted but not deleted
// (messages_retracted_is_deleted). Each case owns a transaction on a disposable loopback database.
let db: pg.Client
beforeAll(async () => {
  const url = new URL(process.env.GUGU_INTEGRATION_DATABASE_URL ?? '')
  if (!['postgres:', 'postgresql:'].includes(url.protocol)
    || !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)) {
    throw new Error('closeMessageRetraction requires disposable loopback PostgreSQL')
  }
  db = new pg.Client({ connectionString: url.href })
  await db.connect()
})
afterAll(async () => { await db?.end() })

type Room = { owner: string; peer: string; chat: string }
async function fixture(body: (room: Room) => Promise<void>) {
  await db.query('BEGIN')
  try {
    const room: Room = { owner: randomUUID(), peer: randomUUID(), chat: randomUUID() }
    for (const [id, name] of [[room.owner, 'Retraction owner'], [room.peer, 'Retraction peer']]) {
      await db.query(`INSERT INTO auth.users(id,aud,role,email,raw_app_meta_data,raw_user_meta_data,created_at,updated_at)
        VALUES ($1,'authenticated','authenticated',$2,'{}','{}',now(),now())`, [id, `${id}@retraction.example.invalid`])
      await db.query(`INSERT INTO identity.users(id,type,display_name) VALUES ($1,'human',$2)
        ON CONFLICT(id) DO UPDATE SET display_name=EXCLUDED.display_name`, [id, name])
    }
    await db.query(`INSERT INTO chat.chats(id,kind,name,creator_user_id) VALUES ($1,'group','Retraction fixture',$2)`, [room.chat, room.owner])
    await db.query(`INSERT INTO chat.chat_members(chat_id,user_id,role) VALUES ($1,$2,'owner'),($1,$3,'member')`, [room.chat, room.owner, room.peer])
    await body(room)
  } finally { await db.query('ROLLBACK') }
}

async function message(room: Room, sender: string, content: string, reply: string | null = null) {
  const id = randomUUID()
  await db.query(`INSERT INTO chat.messages(id,chat_id,sender_user_id,content,content_type,client_message_id,reply_to_message_id)
    VALUES ($1,$2,$3,$4,'text',$1,$5)`, [id, room.chat, sender, content, reply])
  return id
}

/** As `user` through the client role, undone afterwards. */
async function as<T extends pg.QueryResultRow>(user: string, sql: string, params: unknown[] = []) {
  await db.query('SAVEPOINT as_user')
  try {
    await db.query(`SELECT set_config('request.jwt.claims',$1,true), set_config('request.jwt.claim.sub',$2,true)`,
      [JSON.stringify({ sub: user, role: 'authenticated' }), user])
    await db.query('SET LOCAL ROLE authenticated')
    const result = await db.query<T>(sql, params)
    await db.query('RESET ROLE')
    await db.query('RELEASE SAVEPOINT as_user')
    return result.rows
  } catch (error) {
    await db.query('ROLLBACK TO SAVEPOINT as_user')
    await db.query('RELEASE SAVEPOINT as_user')
    throw error
  }
}

describe('message retraction is closed', () => {
  it('a signed-in user can no longer retract a message, their own included, and can still edit it', () => fixture(async room => {
    const mine = await message(room, room.owner, 'said once')
    await expect(as(room.owner, 'UPDATE chat.messages SET retracted_at=now() WHERE id=$1', [mine])).rejects.toMatchObject({ code: '42501' })
    await as(room.owner, `UPDATE chat.messages SET content='said again', edited_at=now() WHERE id=$1`, [mine])
    expect((await db.query('SELECT content, retracted_at FROM chat.messages WHERE id=$1', [mine])).rows[0]).toEqual({ content: 'said again', retracted_at: null })
  }))

  it('no role can write a message retracted but not deleted: an insert by the user, an insert or an update by the database', () => fixture(async room => {
    const insert = `INSERT INTO chat.messages(id,chat_id,sender_user_id,content,content_type,client_message_id,retracted_at)
      VALUES ($1,$2,$3,'retracted on arrival','text',$1,now())`
    const refused = { code: '23514', constraint: 'messages_retracted_is_deleted' }
    // The user may insert messages (table-level INSERT, messages_insert_member): the check refuses this one all the same.
    const allowed = randomUUID()
    await as(room.owner, `INSERT INTO chat.messages(id,chat_id,sender_user_id,content,content_type,client_message_id)
      VALUES ($1,$2,$3,'an ordinary message','text',$1)`, [allowed, room.chat, room.owner])
    expect((await db.query('SELECT count(*)::int AS n FROM chat.messages WHERE id=$1', [allowed])).rows[0]!.n, 'positive control').toBe(1)
    await expect(as(room.owner, insert, [randomUUID(), room.chat, room.owner])).rejects.toMatchObject(refused)
    const kept = await message(room, room.owner, 'kept')
    for (const [sql, params] of [[insert, [randomUUID(), room.chat, room.owner]], ['UPDATE chat.messages SET retracted_at=now() WHERE id=$1', [kept]]] as const) {
      await db.query('SAVEPOINT as_owner')
      await expect(db.query(sql, [...params])).rejects.toMatchObject(refused)
      await db.query('ROLLBACK TO SAVEPOINT as_owner')
      await db.query('RELEASE SAVEPOINT as_owner')
    }
    // Retracted and deleted together is what the release leaves, and stays allowed.
    expect((await db.query('UPDATE chat.messages SET retracted_at=now(), deleted_at=now() WHERE id=$1', [kept])).rowCount).toBe(1)
  }))

  it('the backup of the retracted messages is readable by no API role', () => fixture(async () => {
    for (const role of ['anon', 'authenticated', 'service_role']) {
      const { rows } = await db.query<{ any: boolean }>(`SELECT has_table_privilege($1, 'chat_private.retracted_messages_backup',
        'SELECT, INSERT, UPDATE, DELETE') AS any`, [role])
      expect(rows[0]!.any, role).toBe(false)
    }
  }))

  it('no message is left retracted without being deleted', () => fixture(async () => {
    expect((await db.query('SELECT count(*)::int AS n FROM chat.messages WHERE retracted_at IS NOT NULL AND deleted_at IS NULL')).rows[0]!.n).toBe(0)
  }))

  it('a retracted message the release deleted gives its words to no reader', () => fixture(async room => {
    const original = await message(room, room.owner, 'retracted needle words')
    const reply = await message(room, room.peer, 'an answer', original)
    // What the release did to a retracted message: deleted at the time it was retracted.
    await db.query('UPDATE chat.messages SET retracted_at=now(), deleted_at=now() WHERE id=$1', [original])
    expect(await as(room.peer, 'SELECT * FROM chat.message_reply_preview_for($1,$2)', [original, room.peer]), 'reply preview').toEqual([])
    expect((await as<{ reply_to_content: string | null }>(room.peer, 'SELECT reply_to_content FROM chat.messages_view WHERE id=$1', [reply]))[0]?.reply_to_content ?? null, 'the reply\'s quote').toBeNull()
    const history = await as<{ id: string; content: string | null }>(room.peer, 'SELECT id, content FROM chat.message_history_as($1,$2,NULL,NULL,100)', [room.chat, room.peer])
    expect(history.map(row => row.id), 'history still has the reply (positive control)').toContain(reply)
    expect(history.filter(row => row.content?.includes('needle')), 'history').toEqual([])
    expect(await as(room.peer, 'SELECT id FROM chat.message_search_as($1,$2,$3,NULL,100)', [room.chat, 'needle', room.peer]), 'search').toEqual([])
  }))

  it('the release deletes a message retracted before it, after other writes to messages in the same transaction', () => fixture(async room => {
    await rewindLaterReleases(db, { through: 'rollback-close-message-retraction.sql' })
    const retracted = await message(room, room.owner, 'retracted before the release')
    const kept = await message(room, room.peer, 'never retracted')
    await db.query(`UPDATE chat.messages SET retracted_at='2026-12-01T00:00:00Z' WHERE id=$1`, [retracted])
    // The release runs with these writes' deferred triggers still pending, as an install after other work would.
    await db.query(readFileSync(new URL('../../../supabase/migrations/20261219182500_close_message_retraction.sql', import.meta.url), 'utf8'))
    const rows = (await db.query<{ id: string; deleted_at: Date | null }>('SELECT id, deleted_at FROM chat.messages WHERE id = ANY($1) ORDER BY content', [[retracted, kept]])).rows
    expect(rows).toEqual([{ id: kept, deleted_at: null }, { id: retracted, deleted_at: new Date('2026-12-01T00:00:00Z') }])
    expect((await db.query('SELECT id, content FROM chat_private.retracted_messages_backup WHERE id=$1', [retracted])).rows)
      .toEqual([{ id: retracted, content: 'retracted before the release' }])
    expect((await db.query(`SELECT 1 FROM pg_constraint WHERE conname='messages_retracted_is_deleted'`)).rowCount).toBe(1)
  }))

  it('its rollback gives the deleted retracted messages back their retracted state, and signed-in users the column', () => fixture(async room => {
    const restored = await message(room, room.owner, 'was retracted')
    const deletedSince = await message(room, room.owner, 'deleted later on')
    await db.query(`UPDATE chat.messages SET retracted_at='2026-12-01T00:00:00Z', deleted_at='2026-12-01T00:00:00Z' WHERE id=$1`, [restored])
    await db.query(`UPDATE chat.messages SET retracted_at='2026-12-01T00:00:00Z', deleted_at='2026-12-02T00:00:00Z' WHERE id=$1`, [deletedSince])
    await db.query(`INSERT INTO chat_private.retracted_messages_backup(id,content,retracted_at)
      VALUES ($1,'was retracted','2026-12-01T00:00:00Z'),($2,'deleted later on','2026-12-01T00:00:00Z')`, [restored, deletedSince])
    await rewindLaterReleases(db, { through: 'rollback-close-message-retraction.sql' })
    const rows = (await db.query<{ id: string; deleted: boolean; retracted: boolean }>(`SELECT id, deleted_at IS NOT NULL AS deleted,
      retracted_at IS NOT NULL AS retracted FROM chat.messages WHERE id = ANY($1) ORDER BY content DESC`, [[restored, deletedSince]])).rows
    expect(rows).toEqual([
      { id: restored, deleted: false, retracted: true },
      { id: deletedSince, deleted: true, retracted: true },
    ])
    expect((await db.query(`SELECT has_column_privilege('authenticated','chat.messages','retracted_at','UPDATE') AS may`)).rows[0]!.may).toBe(true)
    expect((await db.query(`SELECT to_regclass('chat_private.retracted_messages_backup') AS backup`)).rows[0]!.backup).toBeNull()
  }))
})
