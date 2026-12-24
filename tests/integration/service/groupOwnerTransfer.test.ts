import { randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'

interface Database {
  connect(): Promise<void>
  end(): Promise<void>
  query<T = Record<string, unknown>>(sql: string, args?: unknown[]): Promise<{ rows: T[] }>
}
const { Client } = createRequire(import.meta.url)('pg') as { Client: new (config: { connectionString: string }) => Database }
let db: Database
let owner: string, heir: string, bystander: string, outsider: string, ownerAgent: string, room: string

async function asUser(id: string) {
  await db.query('SET LOCAL role TO authenticated')
  await db.query("SELECT set_config('request.jwt.claims',$1,true)", [JSON.stringify({ sub: id, role: 'authenticated' })])
}
async function service() { await db.query('RESET role') }
async function rpc(name: string, args: Record<string, unknown>, account: string, actor = account) {
  if (!/^[a-z_]+$/.test(name)) throw new Error('Invalid fixture RPC')
  await asUser(account)
  const all = { ...args, p_as_user_id: actor }
  const { rows } = await db.query<{ value: Record<string, unknown> }>(
    `SELECT chat.${name}(${Object.keys(all).map((key, i) => `${key} => $${i + 1}`).join(',')}) AS value`, Object.values(all))
  return rows[0]!.value
}
const transfer = (target: string, account = owner, actor = account, chat = room) =>
  rpc('transfer_group_owner_as', { p_chat_id: chat, p_new_owner_user_id: target }, account, actor)
async function rejected(work: () => Promise<unknown>) {
  await db.query('SAVEPOINT denied')
  try { await work() } catch (error) {
    await db.query('ROLLBACK TO SAVEPOINT denied')
    return String((error as Error).message)
  }
  throw new Error('Expected rejection')
}
async function roles(chat = room) {
  await service()
  const { rows } = await db.query<{ user_id: string; role: string }>(
    'SELECT user_id, role FROM chat.chat_members WHERE chat_id=$1 ORDER BY user_id', [chat])
  return Object.fromEntries(rows.map(row => [row.user_id, row.role]))
}
async function creator(chat = room) {
  await service()
  return (await db.query<{ creator_user_id: string }>('SELECT creator_user_id FROM chat.chats WHERE id=$1', [chat])).rows[0]!.creator_user_id
}
async function settle() { await service(); await db.query('SET CONSTRAINTS ALL IMMEDIATE') }

beforeAll(async () => {
  const url = new URL(process.env.GUGU_INTEGRATION_DATABASE_URL ?? '')
  if (!['postgres:', 'postgresql:'].includes(url.protocol) || !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)) {
    throw new Error('groupOwnerTransfer requires the disposable loopback database')
  }
  db = new Client({ connectionString: url.href }); await db.connect()
})
afterAll(async () => { if (db) await db.end() })
beforeEach(async () => {
  await db.query('BEGIN')
  owner = randomUUID(); heir = randomUUID(); bystander = randomUUID(); outsider = randomUUID()
  ownerAgent = randomUUID(); room = randomUUID()
  for (const id of [owner, heir, bystander, outsider]) {
    await db.query(`INSERT INTO auth.users(id,aud,role,email,raw_app_meta_data,raw_user_meta_data,created_at,updated_at)
      VALUES ($1,'authenticated','authenticated',$2,'{}','{}',now(),now())`, [id, `${id}@owner-transfer.invalid`])
    await db.query(`INSERT INTO identity.users(id,type,display_name) VALUES ($1,'human',$2)
      ON CONFLICT (id) DO UPDATE SET display_name=EXCLUDED.display_name`, [id, id])
    await db.query(`INSERT INTO identity.gugu_devices(device_id,user_id,label,hostname,platform)
      VALUES ($1,$2,'7676','fixture','darwin')`, [`d-${id}`, id])
  }
  await db.query(`INSERT INTO identity.users(id,type,display_name,owner_user_id,device_id,agent_public)
    VALUES ($1,'agent',$1,$2,$3,true)`, [ownerAgent, owner, `d-${owner}`])
  await db.query(`INSERT INTO chat.chats(id,kind,name,creator_user_id) VALUES ($1,'group','Owner transfer fixture',$2)`, [room, owner])
  await db.query(`INSERT INTO chat.chat_members(chat_id,user_id,role) VALUES
    ($1,$2,'owner'),($1,$3,'member'),($1,$4,'admin'),($1,$5,'member')`, [room, owner, heir, bystander, ownerAgent])
})
afterEach(async () => {
  if (!db) return
  try { await settle() } finally { await db.query('ROLLBACK') }
})

describe('transfer_group_owner_as', () => {
  it('moves the owner seat and creator to a human member and keeps the old owner as admin', async () => {
    expect(await transfer(heir)).toEqual({
      chat_id: room, owner_user_id: heir, previous_owner_user_id: owner, previous_owner_role: 'admin',
    })
    await settle() // the deferred one-human-owner invariant accepts the result
    expect(await roles()).toMatchObject({ [owner]: 'admin', [heir]: 'owner', [bystander]: 'admin', [ownerAgent]: 'member' })
    expect(await creator()).toBe(heir)
    const notices = (await db.query<{ content: string; client_message_id: string }>(
      "SELECT content, client_message_id FROM chat.messages WHERE chat_id=$1 AND content_type='system'", [room])).rows
    expect(notices.map(n => n.content)).toEqual([`${owner} 将群主转让给 ${heir}`])
    expect(notices[0]!.client_message_id).toMatch(new RegExp(`^member-managed:.+:${owner},${heir}$`))
  })

  it('gives the new owner owner-only authority and leaves the old owner a manager', async () => {
    await transfer(heir)
    expect(await rejected(() => transfer(bystander))).toContain('group_owner_required')
    expect((await rpc('set_group_member_role_as', { p_chat_id: room, p_member_user_id: bystander, p_role: 'member' }, owner)).role)
      .toBe('member')
    expect(await rejected(() => rpc('set_group_member_role_as', { p_chat_id: room, p_member_user_id: heir, p_role: 'member' }, owner)))
      .toContain('group_owner_role_protected')
    expect((await rpc('group_info_as', { p_chat_id: room }, heir)).can_dissolve).toBe(true)
    expect((await rpc('group_info_as', { p_chat_id: room }, owner)).can_dissolve).toBe(false)
    expect((await transfer(owner, heir)).owner_user_id).toBe(owner)
    expect(await roles()).toMatchObject({ [owner]: 'owner', [heir]: 'admin' })
  })

  it('emits member revisions so every member re-reads roles', async () => {
    await service()
    await db.query("DELETE FROM chat.account_revisions WHERE resource_key->>'chat_id'=$1", [room])
    await transfer(heir)
    await settle()
    const { rows } = await db.query<{ user_id: string }>(
      "SELECT DISTINCT user_id FROM chat.account_revisions WHERE event='chat_members_changed' AND resource_key->>'chat_id'=$1 ORDER BY user_id", [room])
    console.info(JSON.stringify({ revisions: rows }))
    expect(rows.map(r => r.user_id)).toEqual(expect.arrayContaining([owner, heir, bystander]))
  })

  it('refuses anyone but the owner acting as themself', async () => {
    expect(await rejected(() => transfer(heir, bystander))).toContain('group_owner_required')
    expect(await rejected(() => transfer(heir, owner, ownerAgent))).toContain('group_owner_required')
    expect(await rejected(() => transfer(heir, outsider, owner))).toContain('group_actor_not_authorized')
    expect(await roles()).toMatchObject({ [owner]: 'owner', [heir]: 'member' })
  })

  it('refuses agents, non-members, the owner itself and missing targets', async () => {
    expect(await rejected(() => transfer(ownerAgent))).toContain('group_owner_must_be_human')
    expect(await rejected(() => transfer(outsider))).toContain('group_member_not_found')
    expect(await rejected(() => transfer(owner))).toContain('invalid_group_owner_target')
    expect(await rejected(() => transfer(randomUUID()))).toContain('group_member_not_found')
    expect(await roles()).toMatchObject({ [owner]: 'owner' })
    expect(await creator()).toBe(owner)
  })


  it('refuses archived groups and non-groups', async () => {
    await service()
    await db.query("UPDATE chat.chats SET status='archived' WHERE id=$1", [room])
    expect(await rejected(() => transfer(heir))).toContain('group_owner_required')
    expect(await rejected(() => transfer(heir, owner, owner, randomUUID()))).toContain('not_a_group')
    expect(await roles()).toMatchObject({ [owner]: 'owner', [heir]: 'member' })
  })

  it('is not callable anonymously', async () => {
    await db.query('SAVEPOINT anon')
    await db.query('SET LOCAL role TO anon')
    await expect(db.query('SELECT chat.transfer_group_owner_as($1,$2,$3)', [room, heir, owner])).rejects.toThrow(/permission denied/)
    await db.query('ROLLBACK TO SAVEPOINT anon')
  })
})
