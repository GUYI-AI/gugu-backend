import { randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

/**
 * A group with a mounted folder is a group like any other (20261203170000_groups_only): it admits members and agents by
 * the same rules, and the group-info door answers the same, with no project field, to the owner, members, topics and an
 * owned agent. Each case runs in BEGIN…ROLLBACK, with (mounted) and without a mount.
 */
interface DatabaseClient {
  connect(): Promise<void>
  end(): Promise<void>
  query<Row = never>(sql: string, values?: unknown[]): Promise<{ rows: Row[] }>
}
const { Client } = createRequire(import.meta.url)('pg') as {
  Client: new (config: { connectionString: string }) => DatabaseClient
}
let database: DatabaseClient
let owner: string
let colleague: string
let ownAgent: string
let colleagueAgent: string
let group: string

async function inRollback(mounted: boolean, body: () => Promise<void>): Promise<void> {
  await database.query('BEGIN')
  try {
    await seed(mounted)
    await body()
  } finally {
    await database.query('ROLLBACK')
  }
}

async function seed(mounted: boolean): Promise<void> {
  owner = randomUUID()
  colleague = randomUUID()
  ownAgent = randomUUID()
  colleagueAgent = randomUUID()
  group = randomUUID()
  for (const [id, name] of [[owner, 'owner'], [colleague, 'colleague']]) {
    await database.query(`INSERT INTO identity.users (id, type, display_name) VALUES ($1,'human',$2)`, [id, name])
    await database.query(
      `INSERT INTO identity.gugu_devices (device_id, user_id, label, hostname, platform) VALUES ($1,$2,'pg','pg','darwin')`,
      [`dev-${id}`, id],
    )
  }
  await database.query(
    `INSERT INTO identity.users (id, type, display_name, owner_user_id, device_id) VALUES ($1,'agent','mine',$2,$3),($4,'agent','theirs',$5,$6)`,
    [ownAgent, owner, `dev-${owner}`, colleagueAgent, colleague, `dev-${colleague}`],
  )
  await database.query(`INSERT INTO chat.chats (id, kind, name, creator_user_id) VALUES ($1,'group','proj',$2)`, [group, owner])
  await database.query(`INSERT INTO chat.chat_members (chat_id, user_id, role) VALUES ($1,$2,'owner')`, [group, owner])
  if (mounted) {
    await database.query('INSERT INTO identity.group_mounts (device_id, user_id, chat_id, path) VALUES ($1,$2,$3,$4)',
      [`dev-${owner}`, owner, group, '/proj'])
  }
}

async function denial(userId: string, actor = owner): Promise<string | null> {
  return (await database.query<{ d: string | null }>('SELECT chat.group_add_denial($1,$2,$3) AS d', [group, userId, actor])).rows[0]!.d
}

async function addOwnAgent(): Promise<string> {
  await database.query('SET LOCAL role TO authenticated')
  await database.query("SELECT set_config('request.jwt.claims', $1, true)", [JSON.stringify({ sub: owner, role: 'authenticated' })])
  const status = (await database.query<{ r: { status: string } }>(
    'SELECT chat.add_group_agent($1,$2,NULL,$3) AS r', [group, ownAgent, owner])).rows[0]!.r.status
  await database.query('RESET role')
  return status
}

async function groupInfo(chat = group, account = owner, actor = account): Promise<Record<string, unknown>> {
  await database.query('SET LOCAL role TO authenticated')
  await database.query("SELECT set_config('request.jwt.claims', $1, true)", [JSON.stringify({ sub: account, role: 'authenticated' })])
  const { rows } = await database.query<{ info: Record<string, unknown> }>(
    'SELECT chat.group_info_as($1,$2) AS info', [chat, actor])
  await database.query('RESET role')
  return rows[0]!.info
}

async function rejectedInfo(chat: string, account: string, actor = account): Promise<string> {
  await database.query('SAVEPOINT denied_info')
  try {
    await groupInfo(chat, account, actor)
  } catch (error) {
    await database.query('ROLLBACK TO SAVEPOINT denied_info')
    return String((error as Error).message)
  }
  throw new Error('Expected group-info authorization rejection')
}

beforeAll(async () => {
  const url = new URL(process.env.GUGU_INTEGRATION_DATABASE_URL ?? process.env.GUGU_DATABASE_URL ?? '')
  if (!['postgres:', 'postgresql:'].includes(url.protocol) || !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) {
    throw new Error('mountedGroupInfo.test requires a loopback PostgreSQL database')
  }
  database = new Client({ connectionString: url.href })
  await database.connect()
})
afterAll(async () => { await database?.end() })

for (const mounted of [false, true]) {
describe(`a group ${mounted ? 'with' : 'without'} a mounted folder`, () => {
  it('admits another account, which may then add its own agent; the owner adds its own agent', () => inRollback(mounted, async () => {
    expect(await denial(colleague)).toBeNull()
    await database.query("INSERT INTO chat.chat_members(chat_id,user_id,role) VALUES($1,$2,'member')", [group, colleague])
    expect(await denial(colleagueAgent, colleague)).toBeNull()
    expect(await denial(ownAgent)).toBeNull()
    expect(await addOwnAgent()).toBe('joined')
  }))

  it('answers group info with settings and authority and no project field', () => inRollback(mounted, async () => {
    const info = await groupInfo()
    expect(info).toMatchObject({ id: group, name: 'proj', my_role: 'owner', can_manage: true, can_dissolve: true, can_archive_topic: false })
    expect(info).not.toHaveProperty('is_project_group')
    await database.query("INSERT INTO chat.chat_members(chat_id,user_id,role) VALUES($1,$2,'member')", [group, colleague])
    const member = await groupInfo(group, colleague)
    expect(member).toMatchObject({ id: group, my_role: 'member', can_manage: false })
    for (const key of ['is_project_group', 'device_id', 'root_path', 'path']) expect(member).not.toHaveProperty(key)
    expect(await groupInfo(group, owner, ownAgent)).toMatchObject({ id: group, my_role: null, can_manage: false })
  }))

  it('a topic of the group answers like any topic', () => inRollback(mounted, async () => {
    await addOwnAgent()
    const anchor = randomUUID()
    await database.query("INSERT INTO chat.messages(id,chat_id,sender_user_id,content) VALUES($1,$2,$3,'Topic')", [anchor, group, owner])
    await database.query('SET LOCAL role TO authenticated')
    await database.query("SELECT set_config('request.jwt.claims', $1, true)", [JSON.stringify({ sub: owner, role: 'authenticated' })])
    const topic = (await database.query<{ chat_id: string }>('SELECT * FROM chat.create_topic($1,$2,$3,$4)', [group, anchor, 'Topic', [ownAgent]])).rows[0]!.chat_id
    await database.query('RESET role')
    const info = await groupInfo(topic)
    expect(info).toMatchObject({ my_role: 'owner', can_manage: true, can_archive_topic: true, can_dissolve: false })
    expect(info).not.toHaveProperty('is_project_group')
  }))

  it('returns the same info after an authorized settings update, and nothing to an unrelated caller', () => inRollback(mounted, async () => {
    const before = await groupInfo()
    await database.query('SET LOCAL role TO authenticated')
    const updated = (await database.query<{ info: Record<string, unknown> }>(
      'SELECT chat.update_group_as($1,$2::jsonb,$3) AS info', [group, JSON.stringify({ name: 'Renamed' }), owner])).rows[0]!.info
    await database.query('RESET role')
    expect(updated).toEqual({ ...before, name: 'Renamed' })
    expect(await rejectedInfo(group, colleague)).toContain('group_not_visible')
    expect(await rejectedInfo(group, colleague, ownAgent)).toContain('group_actor_not_authorized')
  }))
})
}
