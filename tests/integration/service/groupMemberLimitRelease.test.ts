import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import pg from 'pg'
import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from 'vitest'
import { rewindLaterReleases } from '../../support/opsRollback'

/** 20270101001102_group_member_limit_only: groups still at the old default of 100 members follow their plan, and the
 * rollback gives the 100 back to those nobody has changed since. It rewinds releases, so it runs alone. */
let db: pg.Client
const version = '20270101001102_group_member_limit_only'
beforeAll(async () => {
  const url = new URL(process.env.GUGU_INTEGRATION_DATABASE_URL ?? '')
  if (!['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) throw Error('groupMemberLimitRelease requires disposable loopback PostgreSQL')
  db = new pg.Client({ connectionString: url.href }); await db.connect()
})
afterAll(async () => { await db?.end() })
beforeEach(async () => { await db.query('BEGIN') })
afterEach(async () => { await db.query('ROLLBACK') })

const rollback = { through: 'rollback-group-member-limit-only.sql' }
const install = async () => {
  await db.query('SET CONSTRAINTS ALL IMMEDIATE; SET CONSTRAINTS ALL DEFERRED')
  await db.query(readFileSync(new URL(`../../../supabase/migrations/${version}.sql`, import.meta.url), 'utf8'))
  await db.query('INSERT INTO gugu_install.releases(version,digest) SELECT $1,digest FROM gugu_install.releases LIMIT 1', [version])
}
const state = async (id: string) => (await db.query(`SELECT c.max_members, o.custom_max FROM chat.chats c
  JOIN chat_private.group_origins o ON o.chat_id=c.id WHERE c.id=$1`, [id])).rows[0]

it('releases only groups still at the old default, and gives it back only to those nobody changed', async () => {
  await rewindLaterReleases(db, rollback)
  const [untouched, changed, chosen, later] = Array.from({ length: 4 }, () => randomUUID())
  for (const [id, cap] of [[untouched, 100], [changed, 100], [chosen, 50], [later, 100]] as const) {
    await db.query("INSERT INTO chat.chats(id,kind,name,creator_user_id,max_members) VALUES ($1,'group','Room',NULL,$2)", [id, cap])
  }
  // As the plan limits recorded the groups that were there before them; `later` was made since, with its own 100.
  await db.query('UPDATE chat_private.group_origins SET custom_max=true, account_id=NULL WHERE chat_id=ANY($1)', [[untouched, changed, chosen]])
  await db.query('UPDATE chat_private.group_origins SET custom_max=true, account_id=$2 WHERE chat_id=$1', [later, randomUUID()])

  await install()
  expect(await state(untouched)).toEqual({ max_members: 2147483647, custom_max: false })
  expect(await state(changed)).toEqual({ max_members: 2147483647, custom_max: false })
  expect(await state(chosen)).toEqual({ max_members: 50, custom_max: true })
  expect(await state(later)).toEqual({ max_members: 100, custom_max: true })

  await db.query('UPDATE chat.chats SET max_members=30 WHERE id=$1', [changed])
  await rewindLaterReleases(db, rollback)
  expect(await state(untouched)).toEqual({ max_members: 100, custom_max: true })
  expect(await state(changed)).toEqual({ max_members: 30, custom_max: true })
  expect(await state(chosen)).toEqual({ max_members: 50, custom_max: true })
  expect((await db.query("SELECT to_regclass('chat_private.released_member_limits') AS t")).rows[0].t).toBeNull()
})

it('records no maker for a group made since, and the rollback gives it to its owner', async () => {
  await rewindLaterReleases(db, rollback)
  await install()
  const [owner, room] = [randomUUID(), randomUUID()]
  await db.query(`INSERT INTO auth.users(id,aud,role,email,raw_app_meta_data,raw_user_meta_data,created_at,updated_at)
    VALUES ($1,'authenticated','authenticated',$2,'{"provider":"email"}','{}',now(),now())`, [owner, owner + '@resource.invalid'])
  await db.query("INSERT INTO chat.chats(id,kind,name,creator_user_id) VALUES ($1,'group','Room',$2)", [room, owner])
  const maker = async () => (await db.query('SELECT account_id FROM chat_private.group_origins WHERE chat_id=$1', [room])).rows[0].account_id
  expect(await maker()).toBeNull()

  await rewindLaterReleases(db, rollback)
  expect(await maker()).toBe(owner)
  expect((await db.query("SELECT to_regclass('chat.idx_chats_group_owner') AS i")).rows[0].i).toBeNull()
})
