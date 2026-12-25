import { randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { BEGIN_READING_REVISIONS } from '../../support/revisionTransaction'

type Row = Record<string, unknown>
interface Db {
  connect(): Promise<void>
  end(): Promise<void>
  query<T = Row>(sql: string, values?: unknown[]): Promise<{ rows: T[] }>
}
const { Client } = createRequire(import.meta.url)('pg') as { Client: new (options: { connectionString: string }) => Db }
const connectionString = process.env.GUGU_INTEGRATION_DATABASE_URL ?? ''
let db: Db
beforeAll(async () => {
  if (!['127.0.0.1', 'localhost', '[::1]'].includes(new URL(connectionString).hostname)) throw new Error('agent path tests require disposable loopback PostgreSQL')
  db = new Client({ connectionString })
  await db.connect()
})
afterAll(async () => { await db?.end() })

/** Runs as a signed-in account; writes stay (the fixture's transaction rolls them back). */
async function as<T = Row>(viewer: string, sql: string, values: unknown[] = []) {
  await db.query("SELECT set_config('request.jwt.claims', $1, true)", [JSON.stringify({ sub: viewer, role: 'authenticated' })])
  await db.query('SET LOCAL ROLE authenticated')
  const { rows } = await db.query<T>(sql, values)
  await db.query('RESET ROLE')
  return rows
}
/** The SQLSTATE a statement is refused with, or null when it is accepted; either way it leaves nothing behind. */
async function refused(viewer: string, sql: string, values: unknown[] = []) {
  await db.query('SAVEPOINT refused')
  try { await as(viewer, sql, values); return null } catch (error) { return (error as { code?: string }).code ?? 'error' } finally {
    await db.query('ROLLBACK TO SAVEPOINT refused')
  }
}
type Fixture = { owner: string; member: string; stranger: string; device: string; chat: string; agent: string }
const PROJECT = '/home/owner/project', PROMPT = '/home/owner/prompt.md'
async function fixture(body: (f: Fixture) => Promise<void>) {
  const [owner, member, stranger, chat] = Array.from({ length: 4 }, () => randomUUID())
  const device = 'paths-' + randomUUID()
  await db.query(BEGIN_READING_REVISIONS)
  try {
    await db.query('INSERT INTO auth.users(id,created_at) SELECT id::uuid, now() FROM unnest($1::text[]) id', [[owner, member, stranger]])
    await db.query("INSERT INTO identity.gugu_devices(device_id,user_id,label,hostname,platform) VALUES ($1,$2,'paths','paths','darwin')", [device, owner])
    const [{ id: agent }] = await as<{ id: string }>(owner, "SELECT id FROM identity.create_owned_agent('Paths agent',NULL,'claude-code',$1,$2,$3)", [device, PROJECT, PROMPT])
    await db.query("INSERT INTO chat.chats(id,kind,name,creator_user_id) VALUES ($1,'group','paths group',$2)", [chat, owner])
    await db.query("INSERT INTO chat.chat_members(chat_id,user_id,role) VALUES ($1,$2,'owner'),($1,$3,'member'),($1,$4,'member')", [chat, owner, member, agent])
    await body({ owner, member, stranger, device, chat, agent: agent! })
  } finally { await db.query('ROLLBACK') }
}
const row = (viewer: string, relation: string, agent: string) =>
  as<{ local_path: string | null; prompt_path: string | null }>(viewer, `SELECT local_path, prompt_path FROM identity.${relation} WHERE id = $1`, [agent])
const stored = (viewer: string, agent: string) =>
  as<{ local_path: string | null; prompt_path: string | null }>(viewer, 'SELECT local_path, prompt_path FROM identity.agent_paths WHERE agent_user_id = $1', [agent])
async function snapshotPath(viewer: string, agent: string) {
  const [{ value }] = await as<{ value: { identities: { id: string; local_path: string | null }[] } }>(viewer, 'SELECT chat.sync_snapshot() AS value')
  return value.identities.find((identity) => identity.id === agent)?.local_path
}

describe('an agent\'s paths are its owner\'s', () => {
  it('the row carries no path for anyone, and the owner reads them where its own agents are read', async () => fixture(async (f) => {
    for (const viewer of [f.owner, f.member]) {
      expect(await row(viewer, 'users', f.agent)).toEqual([{ local_path: null, prompt_path: null }])
    }
    expect(await row(f.stranger, 'users', f.agent)).toEqual([])
    expect(await row(f.owner, 'active_users', f.agent)).toEqual([{ local_path: PROJECT, prompt_path: PROMPT }])
    expect(await stored(f.owner, f.agent)).toEqual([{ local_path: PROJECT, prompt_path: PROMPT }])
    expect(await snapshotPath(f.owner, f.agent)).toBe(PROJECT)
  }))

  it('a fellow group member and a stranger read none', async () => fixture(async (f) => {
    for (const viewer of [f.member, f.stranger]) {
      expect(await row(viewer, 'active_users', f.agent)).toEqual(viewer === f.member ? [{ local_path: null, prompt_path: null }] : [])
      expect(await stored(viewer, f.agent)).toEqual([])
      expect(await refused(viewer, "INSERT INTO identity.agent_paths(agent_user_id, local_path) VALUES ($1,'/tmp/x')", [f.agent])).toBe('42501')
    }
    // The member's snapshot lists the agent (they share a group), without its path.
    expect(await snapshotPath(f.member, f.agent)).toBeNull()
    expect(await snapshotPath(f.stranger, f.agent)).toBeUndefined()
  }))

  it('a write to one column moves that column alone, and NULL clears it', async () => fixture(async (f) => {
    await as(f.owner, "UPDATE identity.users SET local_path = '/home/owner/moved' WHERE id = $1", [f.agent])
    expect(await stored(f.owner, f.agent)).toEqual([{ local_path: '/home/owner/moved', prompt_path: PROMPT }])
    await as(f.owner, 'UPDATE identity.users SET prompt_path = NULL WHERE id = $1', [f.agent])
    expect(await stored(f.owner, f.agent)).toEqual([{ local_path: '/home/owner/moved', prompt_path: null }])
    // A write that names neither column leaves both.
    await as(f.owner, "UPDATE identity.users SET bio = 'unrelated' WHERE id = $1", [f.agent])
    expect(await stored(f.owner, f.agent)).toEqual([{ local_path: '/home/owner/moved', prompt_path: null }])
    expect(await row(f.member, 'users', f.agent)).toEqual([{ local_path: null, prompt_path: null }])
  }))

  it('a provisioned session agent keeps its directory the same way', async () => fixture(async (f) => {
    const id = randomUUID()
    await as(f.owner, "SELECT * FROM identity.provision_taskpage_agent($1,'Session 1','explicit','claude-code',$2,'/home/owner/session')", [id, f.device])
    expect(await row(f.owner, 'users', id)).toEqual([{ local_path: null, prompt_path: null }])
    expect(await stored(f.owner, id)).toEqual([{ local_path: '/home/owner/session', prompt_path: null }])
  }))

  it('a removed identity still refuses a new path and keeps the one it had', async () => fixture(async (f) => {
    await as(f.owner, 'SELECT identity.archive_user($1, true)', [f.agent])
    expect(await refused(f.owner, "UPDATE identity.users SET local_path = '/home/owner/late' WHERE id = $1", [f.agent])).toBe('55000')
    expect(await stored(f.owner, f.agent)).toEqual([{ local_path: PROJECT, prompt_path: PROMPT }])
  }))
})
