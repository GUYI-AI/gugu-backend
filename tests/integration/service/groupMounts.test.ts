import { randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { BEGIN_READING_REVISIONS } from '../../support/revisionTransaction'

/**
 * Groups only (20261203170000_groups_only): a mount is one row (device, path, group), identity.group_mounts.
 *
 *   · any current member mounts paths of their own devices; the same path may be on any number of groups;
 *   · a group with mounts is the same kind of group as one without: no marker, no field, nothing that only grows;
 *   · a direct conversation is a group of two and mounts the same way (20261204170000_dm_mounts); a topic does not;
 *   · paths are private to their owner; other members see per-member counts; leaving drops the leaver's mounts;
 *   · the released publish/list RPCs are legacy shims answered from the same record.
 * Every case runs in BEGIN…ROLLBACK, through the real RPCs as the device's owner.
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

async function inRollback(body: () => Promise<void>): Promise<void> {
  await database.query(BEGIN_READING_REVISIONS)
  try {
    owner = randomUUID()
    colleague = randomUUID()
    for (const [id, name] of [[owner, 'owner'], [colleague, 'colleague']]) {
      await database.query('INSERT INTO auth.users (id) VALUES ($1)', [id])
      await database.query(`INSERT INTO identity.users (id, type, display_name) VALUES ($1,'human',$2) ON CONFLICT (id) DO NOTHING`, [id, name])
      for (const suffix of ['a', 'b']) {
        await database.query(
          `INSERT INTO identity.gugu_devices (device_id, user_id, label, hostname, platform) VALUES ($1,$2,'pg','pg','linux')`,
          [`dev-${suffix}-${id}`, id],
        )
      }
    }
    await body()
  } finally {
    await database.query('ROLLBACK')
  }
}

async function as<T>(account: string, body: () => Promise<T>): Promise<T> {
  await database.query('SET LOCAL role TO authenticated')
  await database.query("SELECT set_config('request.jwt.claims', $1, true)", [JSON.stringify({ sub: account, role: 'authenticated' })])
  try {
    return await body()
  } finally {
    await database.query('RESET role')
  }
}

async function createGroup(id: string, creator: string, name = 'work'): Promise<void> {
  await database.query(`INSERT INTO chat.chats (id, kind, name, creator_user_id) VALUES ($1,'group',$2,$3)`, [id, name, creator])
  await database.query(`INSERT INTO chat.chat_members (chat_id, user_id, role) VALUES ($1,$2,'owner')`, [id, creator])
}

type Published = { local: string; chat: string | null; path?: string }

/** The device's whole project list, as its host publishes it. */
async function publish(account: string, device: 'a' | 'b', projects: Published[]): Promise<void> {
  const payload = projects.map(({ local, chat, path = '/work' }) => ({
    local_project_id: local, name: 'local-name', root_path: path, created_at: new Date().toISOString(), chat_id: chat,
    folders: [{ workspace_id: `ws-${local}`, kind: 'root', path, attached_at: new Date().toISOString() }],
  }))
  await as(account, () => database.query('SELECT identity.publish_device_projects($1,$2::jsonb)', [`dev-${device}-${account}`, JSON.stringify(payload)]))
}

type Mount = { chat_id: string; path: string }

/** Runs one statement as the account inside a savepoint; a failure comes back as its message, the transaction intact. */
async function attempt<Row>(account: string, sql: string, args: unknown[]): Promise<{ rows: Row[] } | string> {
  await database.query('SAVEPOINT attempt')
  await database.query('SET LOCAL role TO authenticated')
  await database.query("SELECT set_config('request.jwt.claims', $1, true)", [JSON.stringify({ sub: account, role: 'authenticated' })])
  try {
    const result = await database.query<Row>(sql, args)
    await database.query('RESET role')
    await database.query('RELEASE SAVEPOINT attempt')
    return result
  } catch (error) {
    await database.query('ROLLBACK TO SAVEPOINT attempt')
    await database.query('RESET role')
    return String((error as Error).message)
  }
}

/** Mounts each path through the row RPC; a membership refusal is reported back instead of thrown. */
async function mount(account: string, device: 'a' | 'b', mounts: Mount[]): Promise<{ changed: boolean; rejected: Mount[] }> {
  let changed = false
  const rejected: Mount[] = []
  for (const one of mounts) {
    const result = await attempt<{ r: boolean }>(account, 'SELECT identity.mount_group_folder($1,$2,$3) AS r', [`dev-${device}-${account}`, one.chat_id, one.path])
    if (typeof result === 'string') {
      if (!/Group membership required/.test(result)) throw new Error(result)
      rejected.push(one)
    } else changed ||= result.rows[0]!.r
  }
  return { changed, rejected }
}

async function unmount(account: string, device: 'a' | 'b', one: Mount): Promise<boolean> {
  return as(account, async () => (await database.query<{ r: boolean }>(
    'SELECT identity.unmount_group_folder($1,$2,$3) AS r', [`dev-${device}-${account}`, one.chat_id, one.path])).rows[0]!.r)
}

async function mine(account: string): Promise<{ chat_id: string; device_id: string; path: string }[]> {
  return as(account, async () => (await database.query<{ r: { chat_id: string; device_id: string; path: string; created_at: string }[] }>(
    'SELECT identity.list_my_mounts() AS r')).rows[0]!.r.map(({ chat_id, device_id, path }) => ({ chat_id, device_id, path })))
}

async function counts(chatId: string, account: string): Promise<unknown[]> {
  return as(account, async () => (await database.query<{ r: unknown[] }>('SELECT chat.list_group_mounts($1) AS r', [chatId])).rows[0]!.r)
}

/** device_changed revisions with kind 'mounts' for the account's device a. */
async function revision(account: string): Promise<string> {
  return (await database.query<{ n: string }>(`SELECT count(*)::text AS n FROM chat.account_revisions WHERE user_id = $1
    AND event = 'device_changed' AND resource_key = jsonb_build_object('device_id', $2::text, 'kind', 'mounts')`, [account, `dev-a-${account}`])).rows[0]!.n
}

type Listed = { chat_id: string; name: string; status: string; bindings: { device_id: string; local_project_id: string; root_path: string }[] }

async function listAs(account: string): Promise<Listed[]> {
  return as(account, async () => (await database.query<{ r: Listed[] }>('SELECT identity.list_my_projects() AS r')).rows[0]!.r)
}

async function infoAs(chatId: string, account: string): Promise<Record<string, unknown>> {
  return as(account, async () => (await database.query<{ i: Record<string, unknown> }>('SELECT chat.group_info_as($1,$2) AS i', [chatId, account])).rows[0]!.i)
}

beforeAll(async () => {
  const url = new URL(process.env.GUGU_INTEGRATION_DATABASE_URL ?? process.env.GUGU_DATABASE_URL ?? '')
  if (!['postgres:', 'postgresql:'].includes(url.protocol) || !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) {
    throw new Error('groupMounts.test requires a loopback PostgreSQL database')
  }
  database = new Client({ connectionString: url.href })
  await database.connect()
})
afterAll(async () => { await database?.end() })

describe('identity.mount_group_folder / unmount_group_folder', () => {
  it('a member mounts paths of their own devices; the same path may be on two groups; a group gains no marker', () => inRollback(async () => {
    const one = randomUUID(), two = randomUUID()
    await createGroup(one, owner)
    await createGroup(two, colleague)
    await database.query(`INSERT INTO chat.chat_members (chat_id, user_id, role) VALUES ($1,$2,'member')`, [two, owner])
    const before = await infoAs(one, owner)
    expect(await mount(owner, 'a', [{ chat_id: one, path: '/src' }, { chat_id: two, path: '/src' }, { chat_id: two, path: '/docs' }]))
      .toEqual({ changed: true, rejected: [] })
    expect(await mount(owner, 'b', [{ chat_id: one, path: '/src' }])).toEqual({ changed: true, rejected: [] })
    expect(await mine(owner)).toHaveLength(4)
    expect(await mine(owner)).toEqual(expect.arrayContaining([
      { chat_id: one, device_id: `dev-a-${owner}`, path: '/src' },
      { chat_id: two, device_id: `dev-a-${owner}`, path: '/src' },
      { chat_id: two, device_id: `dev-a-${owner}`, path: '/docs' },
      { chat_id: one, device_id: `dev-b-${owner}`, path: '/src' },
    ]))
    // 0 → 1 mount changes nothing about the group.
    expect(await infoAs(one, owner)).toEqual(before)
    expect(before).not.toHaveProperty('is_project_group')
  }))

  it('mounting twice and unmounting what is not there change nothing; a revision only on change (control: a change does)', () => inRollback(async () => {
    const group = randomUUID()
    await createGroup(group, owner)
    expect((await mount(owner, 'a', [{ chat_id: group, path: '/old' }])).changed).toBe(true)
    const r0 = await revision(owner)
    expect((await mount(owner, 'a', [{ chat_id: group, path: '/old' }])).changed).toBe(false)
    expect(await unmount(owner, 'a', { chat_id: group, path: '/never' })).toBe(false)
    expect(await revision(owner)).toBe(r0)
    expect(await unmount(owner, 'a', { chat_id: group, path: '/old' })).toBe(true)
    expect(await revision(owner)).not.toBe(r0)
    expect(await mine(owner)).toEqual([])
  }))

  it('refuses groups the caller is not a current member of, archived groups and ids with no group (control: a member mounts)', () => inRollback(async () => {
    const theirs = randomUUID(), archived = randomUUID(), member = randomUUID(), missing = randomUUID()
    await createGroup(theirs, colleague)
    await createGroup(archived, owner)
    await createGroup(member, owner)
    await database.query("UPDATE chat.chats SET status='archived' WHERE id=$1", [archived])
    const result = await mount(owner, 'a', [
      { chat_id: theirs, path: '/x' }, { chat_id: archived, path: '/x' }, { chat_id: missing, path: '/x' }, { chat_id: member, path: '/x' },
    ])
    expect(result.rejected.map(({ chat_id }) => chat_id).sort()).toEqual([theirs, archived, missing].sort())
    expect(await mine(owner)).toEqual([{ chat_id: member, device_id: `dev-a-${owner}`, path: '/x' }])
  }))

  it("refuses another account's device, empty paths and anon; clients cannot write the table or read the legacy derivation", () => inRollback(async () => {
    const group = randomUUID()
    await createGroup(group, owner)
    for (const [device, path, error] of [[`dev-a-${colleague}`, '/x', /not owned/], [`dev-a-${owner}`, '', /path is required/]] as const) {
      expect(await attempt(owner, 'SELECT identity.mount_group_folder($1,$2,$3)', [device, group, path])).toMatch(error)
    }
    const { rows } = await database.query<Record<string, boolean>>(`SELECT
      has_function_privilege('anon','identity.mount_group_folder(text,text,text)','EXECUTE') AS anon,
      has_function_privilege('authenticated','identity.mount_group_folder(text,text,text)','EXECUTE') AS authed,
      COALESCE(has_function_privilege('authenticated',to_regprocedure('identity.legacy_project_mounts(text,uuid)')::oid,'EXECUTE'),false) AS legacy,
      has_table_privilege('authenticated','identity.group_mounts','SELECT') AS read,
      has_table_privilege('authenticated','identity.group_mounts','INSERT') AS write`)
    expect(rows[0]).toEqual({ anon: false, authed: true, legacy: false, read: true, write: false })
    expect(await mine(owner)).toEqual([])
  }))
})

describe('privacy and leaving', () => {
  it('paths stay with their owner; other members see counts; a leaver loses their mounts and cannot mount again', () => inRollback(async () => {
    const group = randomUUID()
    await createGroup(group, owner)
    await database.query("INSERT INTO chat.chat_members (chat_id,user_id,role) VALUES ($1,$2,'member')", [group, colleague])
    await mount(owner, 'a', [{ chat_id: group, path: '/owner/private' }])
    await mount(colleague, 'a', [{ chat_id: group, path: '/colleague/first' }])
    await mount(colleague, 'b', [{ chat_id: group, path: '/colleague/second' }, { chat_id: group, path: '/colleague/first' }])

    expect((await mine(colleague)).map(({ path }) => path).sort()).toEqual(['/colleague/first', '/colleague/first', '/colleague/second'])
    const visible = await as(colleague, async () => (await database.query('SELECT path FROM identity.group_mounts')).rows)
    expect(visible).toHaveLength(3)
    expect(await counts(group, owner)).toEqual(expect.arrayContaining([
      { user_id: colleague, folder_count: 2 }, { user_id: owner, folder_count: 1 },
    ]))

    await database.query('DELETE FROM chat.chat_members WHERE chat_id = $1 AND user_id = $2', [group, colleague])
    expect(await mine(colleague)).toEqual([])
    expect((await database.query('SELECT 1 FROM identity.group_mounts WHERE user_id=$1', [colleague])).rows).toHaveLength(0)
    expect(await counts(group, owner)).toEqual([{ user_id: owner, folder_count: 1 }])
    expect((await mount(colleague, 'a', [{ chat_id: group, path: '/again' }])).rejected).toEqual([{ chat_id: group, path: '/again' }])
  }))

  it('a direct conversation is a group of two: its members mount and read counts; a topic still cannot; a group is unchanged', () => inRollback(async () => {
    const direct = randomUUID(), group = randomUUID(), topic = randomUUID(), anchor = randomUUID(), outsiders = randomUUID()
    await database.query(`INSERT INTO chat.chats (id, kind, name) VALUES ($1,'dm',NULL)`, [direct])
    await database.query(`INSERT INTO chat.chat_members (chat_id, user_id, role) VALUES ($1,$2,'member'), ($1,$3,'member')`, [direct, owner, colleague])
    await database.query(`INSERT INTO chat.chats (id, kind, name) VALUES ($1,'dm',NULL)`, [outsiders])
    await database.query(`INSERT INTO chat.chat_members (chat_id, user_id, role) VALUES ($1,$2,'member')`, [outsiders, colleague])
    await createGroup(group, owner)
    await database.query(`INSERT INTO chat.messages (id, chat_id, sender_user_id, content) VALUES ($1,$2,$3,'source')`, [anchor, group, owner])
    await database.query(`INSERT INTO chat.chats (id, kind, name, creator_user_id, source_chat_id, source_message_id) VALUES ($1,'topic','t',$2,$3,$4)`,
      [topic, owner, group, anchor])
    await database.query(`INSERT INTO chat.chat_members (chat_id, user_id, role) VALUES ($1,$2,'owner')`, [topic, owner])

    const result = await mount(owner, 'a', [
      { chat_id: direct, path: '/dm' }, { chat_id: topic, path: '/topic' }, { chat_id: outsiders, path: '/x' }, { chat_id: group, path: '/group' },
    ])
    expect(result.rejected.map(({ chat_id }) => chat_id).sort()).toEqual([topic, outsiders].sort())
    expect((await mine(owner)).map(({ chat_id, path }) => [chat_id, path]).sort())
      .toEqual([[direct, '/dm'], [group, '/group']].sort())
    expect(await counts(direct, colleague)).toEqual([{ user_id: owner, folder_count: 1 }])
    expect(await counts(group, owner)).toEqual([{ user_id: owner, folder_count: 1 }])
    const read = await attempt(owner, 'SELECT chat.list_group_mounts($1) AS r', [topic])
    expect(read).toMatch(/Group membership required/)

    await database.query("UPDATE chat.chats SET status='archived' WHERE id=$1", [direct])
    expect((await mount(owner, 'b', [{ chat_id: direct, path: '/late' }])).rejected).toEqual([{ chat_id: direct, path: '/late' }])
    expect(await unmount(owner, 'a', { chat_id: direct, path: '/dm' })).toBe(true)
  }))
})

// @@@legacy-shim - the released RPCs, answered from the mount record until 0.3.15 retires.
describe('legacy project RPCs', () => {
  it('the old publish writes the frozen project rows and derives the device mounts from them', () => inRollback(async () => {
    const mineGroup = randomUUID(), theirs = randomUUID()
    await createGroup(mineGroup, colleague, 'mine')
    await createGroup(theirs, owner)
    const payload = (rows: Published[]) => JSON.stringify(rows.map(({ local, chat, path = '/work' }) => ({
      local_project_id: local, name: 'n', root_path: path, created_at: '2026-11-01T00:00:00.000Z', chat_id: chat,
      folders: [{ workspace_id: `ws-${local}`, kind: 'root', path, attached_at: null },
        { workspace_id: `ws2-${local}`, kind: 'attached', path: `${path}-extra`, attached_at: null }],
    })))
    const v2 = await as(colleague, async () => (await database.query<{ r: { changed: boolean; rejected: string[] } }>(
      'SELECT identity.publish_device_projects_v2($1,$2::jsonb) AS r', [`dev-a-${colleague}`, payload([{ local: 'own', chat: mineGroup }, { local: 'foreign', chat: theirs }])])).rows[0]!.r)
    expect(v2).toEqual({ changed: true, rejected: ['foreign'] })
    expect((await mine(colleague)).map(({ chat_id, path }) => [chat_id, path]).sort())
      .toEqual([[mineGroup, '/work'], [mineGroup, '/work-extra']])
    const again = await as(colleague, async () => (await database.query<{ r: boolean }>(
      'SELECT identity.publish_device_projects($1,$2::jsonb) AS r', [`dev-a-${colleague}`, payload([{ local: 'own', chat: mineGroup }, { local: 'foreign', chat: theirs }])])).rows[0]!.r)
    expect(again).toBe(false)
    await publish(colleague, 'a', [])
    expect(await mine(colleague)).toEqual([])
  }))

  it('an old client on the same device changes only the mounts its own project rows stand for', () => inRollback(async () => {
    const group = randomUUID()
    await createGroup(group, colleague, 'shared')
    const fresh = { chat_id: group, path: '/fresh' }
    expect((await mount(colleague, 'a', [fresh])).changed).toBe(true)
    // An old client signs in on the same device with no projects (control below: its own project does mount).
    await publish(colleague, 'a', [])
    expect(await mine(colleague)).toEqual([{ chat_id: group, device_id: `dev-a-${colleague}`, path: '/fresh' }])
    await publish(colleague, 'a', [{ local: 'old', chat: group, path: '/legacy' }])
    expect((await mine(colleague)).map(({ path }) => path).sort()).toEqual(['/fresh', '/legacy'])
    // A newer client removes the old project's mount; the old client republishing the same list does not bring it back.
    expect(await unmount(colleague, 'a', { chat_id: group, path: '/legacy' })).toBe(true)
    await publish(colleague, 'a', [{ local: 'old', chat: group, path: '/legacy' }])
    expect((await mine(colleague)).map(({ path }) => path)).toEqual(['/fresh'])
    // Dropping the project from the old list removes only what it stood for.
    await publish(colleague, 'a', [{ local: 'old', chat: group, path: '/legacy2' }])
    await publish(colleague, 'a', [])
    expect((await mine(colleague)).map(({ path }) => path)).toEqual(['/fresh'])
  }))

  it('list_my_projects lists only groups where one of my devices has a bound row; is_my_project agrees', () => inRollback(async () => {
    const work = randomUUID(), plain = randomUUID(), dm = randomUUID()
    await createGroup(work, owner)
    await createGroup(plain, owner, 'chat')
    await database.query(`INSERT INTO chat.chats (id, kind, name) VALUES ($1,'dm',NULL)`, [dm])
    await publish(owner, 'a', [{ local: 'p1', chat: work }])
    const isMine = (chatId: string, account: string) =>
      as(account, async () => (await database.query<{ m: boolean }>('SELECT identity.is_my_project($1) AS m', [chatId])).rows[0]!.m)
    expect((await listAs(owner)).map((p) => [p.chat_id, p.name, p.bindings.map((b) => b.root_path)])).toEqual([[work, 'work', ['/work']]])
    expect(await isMine(work, owner)).toBe(true)
    expect(await isMine(plain, owner)).toBe(false)
    expect(await isMine(dm, owner)).toBe(false)
    // A member without a mount, and a group whose last folder is gone: plain groups.
    await database.query(`INSERT INTO chat.chat_members (chat_id, user_id, role) VALUES ($1,$2,'member')`, [work, colleague])
    expect(await isMine(work, colleague)).toBe(false)
    expect(await listAs(colleague)).toEqual([])
    await publish(owner, 'a', [])
    expect(await listAs(owner)).toEqual([])
    expect(await isMine(work, owner)).toBe(false)
  }))

  it('a former member who knows the group id gets nothing by binding it', () => inRollback(async () => {
    const work = randomUUID()
    await createGroup(work, owner)
    await publish(owner, 'a', [{ local: 'p1', chat: work }])
    await publish(colleague, 'a', [{ local: 'stolen', chat: work }])
    expect(await listAs(colleague)).toEqual([])
    expect(await mine(colleague)).toEqual([])
    expect((await database.query('SELECT chat_id FROM identity.device_projects WHERE local_project_id=$1', ['stolen'])).rows).toEqual([{ chat_id: null }])
  }))

  it('the shims are not callable by anon, and the dropped project objects are gone', () => inRollback(async () => {
    const { rows } = await database.query<Record<string, unknown>>(`SELECT
      has_function_privilege('anon','identity.list_my_projects()','EXECUTE') AS list_anon,
      has_function_privilege('anon','identity.is_my_project(text)','EXECUTE') AS is_anon,
      to_regclass('chat.project_groups') AS marker,
      to_regprocedure('chat.is_project_group(text)') AS is_group,
      to_regprocedure('chat.is_project_owner(text,text)') AS is_owner,
      to_regprocedure('chat.may_bind_project_group(text,text)') AS may_bind,
      to_regprocedure('identity.set_device_project_removed(text,text,boolean,uuid)') AS set_removed`)
    expect(rows[0]).toEqual({ list_anon: false, is_anon: false, marker: null, is_group: null, is_owner: null, may_bind: null, set_removed: null })
  }))
})
