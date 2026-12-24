import { randomUUID } from 'node:crypto'
import pg from 'pg'
import { afterAll, beforeAll, expect, it } from 'vitest'

/**
 * A seat's settings (pin, mute) have their own version, settings_version (20261212200502). The seat's `version` keeps its
 * meaning: only the read writes move it. The `self` pin / mute events carry both; the write reads its settings_version back.
 */
let db: pg.Client
const users: string[] = [], chats: string[] = []
beforeAll(async () => {
  const url = new URL(process.env.GUGU_INTEGRATION_DATABASE_URL ?? '')
  if (!['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)) throw new Error('seatSettingsVersion requires disposable loopback PostgreSQL')
  db = new pg.Client({ connectionString: url.href })
  await db.connect()
  await db.query("SET statement_timeout='20s'")
})
afterAll(async () => {
  await db.query('DELETE FROM chat.chats WHERE id=ANY($1::text[])', [chats])
  await db.query('DELETE FROM auth.users WHERE id::text=ANY($1::text[])', [users])
  await db.query('DELETE FROM identity.users WHERE id=ANY($1::text[])', [users])
  await db.query('DELETE FROM chat.account_revision_heads WHERE user_id=ANY($1::text[])', [users])
  await db?.end()
})

async function person(): Promise<string> {
  const id = randomUUID()
  await db.query("INSERT INTO auth.users(id,email) VALUES ($1::uuid, $1 || '@seat-version.invalid')", [id])
  await db.query("INSERT INTO identity.users(id,type,display_name) VALUES ($1,'human','seat version') ON CONFLICT (id) DO NOTHING", [id])
  users.push(id)
  return id
}
/** One committed transaction as `as`: the statement's rows and the `self` events it sent to `as`. */
async function act(as: string, sql: string, values: unknown[] = []): Promise<{ rows: any[]; self: any[] }> {
  const before = (await db.query('SELECT clock_timestamp()::text AS t')).rows[0].t
  await db.query('BEGIN')
  let rows: any[]
  try {
    await db.query("SELECT set_config('request.jwt.claims',$1,true)", [JSON.stringify({ sub: as, role: 'authenticated' })])
    await db.query('SET LOCAL ROLE authenticated')
    rows = (await db.query(sql, values)).rows
    await db.query('COMMIT')
  } catch (error) { await db.query('ROLLBACK'); throw error }
  const self = (await db.query("SELECT payload FROM realtime.messages WHERE inserted_at >= $1::timestamptz AND topic=$2 AND event='self' ORDER BY inserted_at",
    [before, `user:${as}`])).rows.map(r => r.payload)
  return { rows, self }
}
const versions = async (chat: string, user: string) => {
  const row = (await db.query('SELECT version, settings_version FROM chat.chat_members WHERE chat_id=$1 AND user_id=$2', [chat, user])).rows[0]
  return { version: Number(row.version), settings: Number(row.settings_version) }
}

it('pin and mute move settings_version only, read writes move version only, other updates move neither', async () => {
  const [a, b] = [await person(), await person()]
  const g = randomUUID()
  await db.query("INSERT INTO chat.chats(id,kind,name,creator_user_id) VALUES ($1,'group','seat version',$2)", [g, a])
  chats.push(g)
  await db.query("INSERT INTO chat.chat_members(chat_id,user_id,role,listen_mode) VALUES ($1,$2,'owner','passive'),($1,$3,'member','passive')", [g, a, b])
  await db.query("INSERT INTO chat.messages(id,chat_id,sender_user_id,content,content_type) VALUES ($1,$2,$3,'one','text'),($4,$2,$3,'two','text')", [randomUUID(), g, a, randomUUID()])
  const v0 = await versions(g, b)

  // pin: the write answers the committed settings version (PostgREST return=representation); the event carries both keys
  const pin = await act(b, 'UPDATE chat.chat_members SET is_pinned=true WHERE chat_id=$1 AND user_id=$2 RETURNING version, settings_version', [g, b])
  expect(pin.rows).toEqual([{ version: v0.version, settings_version: v0.settings + 1 }])
  expect(pin.self).toEqual([expect.objectContaining({ chat_id: g, kind: 'pin', value: true, version: v0.version, settings_version: v0.settings + 1 })])
  // mute
  const mute = await act(b, "UPDATE chat.chat_members SET notification_level='none' WHERE chat_id=$1 AND user_id=$2 RETURNING version, settings_version", [g, b])
  expect(mute.rows).toEqual([{ version: v0.version, settings_version: v0.settings + 2 }])
  expect(mute.self).toEqual([expect.objectContaining({ kind: 'mute', value: 'none', version: v0.version, settings_version: v0.settings + 2 })])
  // a read write moves version once, not settings_version
  const read = await act(b, 'SELECT * FROM chat.mark_read($1,1,NULL)', [g])
  expect(await versions(g, b)).toEqual({ version: v0.version + 1, settings: v0.settings + 2 })
  expect(read.self).toEqual([expect.objectContaining({ kind: 'read', value: 1, version: v0.version + 1 })])
  expect(read.self[0]).not.toHaveProperty('settings_version')
  // nothing changed, or columns other than pin and mute: neither moves
  await act(b, 'UPDATE chat.chat_members SET is_pinned=true WHERE chat_id=$1 AND user_id=$2', [g, b])
  await db.query("UPDATE chat.chat_members SET updated_at=now(), listen_mode='active', role='admin' WHERE chat_id=$1 AND user_id=$2", [g, b])
  expect(await versions(g, b)).toEqual({ version: v0.version + 1, settings: v0.settings + 2 })
  // a client cannot write the settings version itself
  await expect(act(b, 'UPDATE chat.chat_members SET settings_version=99 WHERE chat_id=$1 AND user_id=$2', [g, b])).rejects.toMatchObject({ code: '42501' })
})
