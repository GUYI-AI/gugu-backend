import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import pg from 'pg'
import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from 'vitest'
import { rewindLaterReleases } from '../../support/opsRollback'

/** 20270101002200_remove_invite_link_switch: the invite link setting becomes the joining mode, no group gets more open,
 * and the column released clients read cannot be written. It rewinds releases, so it runs alone. */
let db: pg.Client
beforeAll(async () => {
  const url = new URL(process.env.GUGU_INTEGRATION_DATABASE_URL ?? '')
  if (!['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) throw Error('removeInviteLinkSwitch requires disposable loopback PostgreSQL')
  db = new pg.Client({ connectionString: url.href }); await db.connect()
})
afterAll(async () => { await db?.end() })
beforeEach(async () => { await db.query('BEGIN') })
afterEach(async () => { await db.query('ROLLBACK') })

const install = () => db.query(readFileSync(new URL('../../../supabase/migrations/20270101002200_remove_invite_link_switch.sql', import.meta.url), 'utf8'))

async function person() {
  const id = randomUUID()
  await db.query("INSERT INTO auth.users(id,email) VALUES($1::uuid,$2)", [id, `${id}@invite-switch.invalid`])
  await db.query("INSERT INTO identity.users(id,type,display_name) VALUES($1,'human','invite switch') ON CONFLICT (id) DO NOTHING", [id])
  return id
}
async function group(owner: string, mode: string, linkOn?: boolean) {
  const id = randomUUID()
  await db.query("INSERT INTO chat.chats(id,kind,name,creator_user_id,join_mode) VALUES($1,'group','invite switch',$2,$3)", [id, owner, mode])
  await db.query("INSERT INTO chat.chat_members(chat_id,user_id,role) VALUES($1,$2,'owner')", [id, owner])
  if (linkOn !== undefined) await db.query('UPDATE chat.chats SET invite_link_enabled=$2 WHERE id=$1', [id, linkOn])
  return id
}
const row = async (chat: string) => (await db.query(
  'SELECT join_mode, invite_link_enabled AS link, public_id, join_token FROM chat.chats WHERE id=$1', [chat])).rows[0]
/** One call as a signed-in person; a refusal is its message and leaves the transaction usable. */
async function as(user: string, sql: string, values: unknown[]) {
  await db.query('SAVEPOINT call')
  try {
    await db.query("SELECT set_config('request.jwt.claims',$1,true)", [JSON.stringify({ sub: user, role: 'authenticated' })])
    await db.query('SET LOCAL ROLE authenticated')
    const { rows } = await db.query(sql, values)
    await db.query('RESET ROLE')
    await db.query('RELEASE SAVEPOINT call')
    return rows[0]
  } catch (error) {
    await db.query('ROLLBACK TO SAVEPOINT call')
    return { refused: (error as Error).message }
  }
}
const update = (owner: string, chat: string, changes: object) =>
  as(owner, 'SELECT chat.update_group_as($1,$2,$3) AS info', [chat, JSON.stringify(changes), owner])

it('turns a closed link into invite only, and leaves every other group as it was', async () => {
  await rewindLaterReleases(db, { through: 'rollback-remove-invite-link-switch.sql' })
  const owner = await person(), stranger = await person()
  const closed = [await group(owner, 'open', false), await group(owner, 'approval', false), await group(owner, 'invite_only', false)]
  const open = await group(owner, 'open', true), approval = await group(owner, 'approval', true), invited = await group(owner, 'invite_only', true)
  await db.query('SET CONSTRAINTS ALL IMMEDIATE; SET CONSTRAINTS ALL DEFERRED')
  const heads = async () => (await db.query(`SELECT chat_id, settings_v FROM chat.chat_event_heads
    WHERE chat_id=ANY($1) ORDER BY chat_id`, [closed])).rows
  const before = await heads()
  expect(before).toHaveLength(closed.length)

  await install()
  // No room change is announced: one announcement a group does not fit in a release when many groups change.
  expect(await heads()).toEqual(before)
  expect((await db.query(`SELECT tgname FROM pg_trigger WHERE tgrelid='chat.chats'::regclass AND NOT tgisinternal
    AND tgenabled<>'O'`)).rows).toEqual([])

  for (const chat of closed) expect(await row(chat)).toMatchObject({ join_mode: 'invite_only', link: false })
  expect(await row(open)).toMatchObject({ join_mode: 'open', link: true })
  expect(await row(approval)).toMatchObject({ join_mode: 'approval', link: true })
  expect(await row(invited)).toMatchObject({ join_mode: 'invite_only', link: false })
  for (const chat of closed) {
    const { public_id: publicId, join_token: token } = await row(chat)
    expect(await as(stranger, 'SELECT * FROM chat.join_public_group($1,$2)', [publicId, token])).toEqual({ refused: 'group_invite_only' })
    expect(await as(stranger, 'SELECT chat.request_group_join($1,$2,NULL)', [publicId, token])).toEqual({ refused: '该群仅限邀请加入' })
    expect(await as(stranger, 'SELECT chat.request_group_join_by_id($1,NULL)', [publicId])).toEqual({ refused: 'group_invite_only' })
  }
})

it('follows the joining mode, and refuses a client that still writes the switch without changing anything else', async () => {
  const owner = await person()
  const chat = await group(owner, 'open')
  expect(await row(chat)).toMatchObject({ link: true })
  expect(await update(owner, chat, { join_mode: 'invite_only' })).toMatchObject({ info: { invite_link_enabled: false } })
  expect(await update(owner, chat, { join_mode: 'approval' })).toMatchObject({ info: { invite_link_enabled: true } })
  for (const changes of [{ invite_link_enabled: false }, { invite_link_enabled: true, name: 'Renamed' }])
    expect(await update(owner, chat, changes)).toEqual({ refused: '邀请链接开关已下线：要关掉自己进群，请把加入方式改为仅邀请；设置未更改' })
  expect((await db.query('SELECT name, join_mode FROM chat.chats WHERE id=$1', [chat])).rows).toEqual([{ name: 'invite switch', join_mode: 'approval' }])
  await expect(db.query('UPDATE chat.chats SET invite_link_enabled=false WHERE id=$1', [chat])).rejects.toMatchObject({ code: '428C9' })
})

it('rolls back to a switch that keeps what each group had, so nothing opens', async () => {
  const owner = await person(), stranger = await person()
  const invited = await group(owner, 'invite_only'), open = await group(owner, 'open')
  await rewindLaterReleases(db, { through: 'rollback-remove-invite-link-switch.sql' })
  expect(await row(invited)).toMatchObject({ join_mode: 'invite_only', link: false })
  expect(await row(open)).toMatchObject({ join_mode: 'open', link: true })
  expect(await update(owner, open, { invite_link_enabled: false })).toMatchObject({ info: { invite_link_enabled: false } })
  const { public_id: publicId, join_token: token } = await row(open)
  expect(await as(stranger, 'SELECT * FROM chat.join_public_group($1,$2)', [publicId, token])).toEqual({ refused: 'group_self_serve_closed' })
  await install()
  expect(await row(open)).toMatchObject({ join_mode: 'invite_only', link: false })
})
