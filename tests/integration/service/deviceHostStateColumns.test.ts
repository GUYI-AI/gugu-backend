import { randomUUID } from 'node:crypto'
import { Client } from 'pg'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { rewindLaterReleases } from '../../support/opsRollback'
import { BEGIN_READING_REVISIONS } from '../../support/revisionTransaction'

// Step 1: server_disk / tunnel_active_at columns, the transition copy from
// capabilities, registration fields, and revisions read from the columns.
const GiB = 1024 ** 3
let db: Client
let owner: string, device: string
const caps = (extra: Record<string, unknown> = {}) => ({ host_kind: 'server', runtimes: ['codex'], ...extra })
const head = async () => (await db.query('SELECT revision::text FROM chat.account_revision_heads WHERE user_id=$1', [owner])).rows[0]?.revision ?? '0'
const revisions = async (after: string) =>
  (await db.query('SELECT event FROM chat.account_revisions WHERE user_id=$1 AND revision>$2 ORDER BY revision', [owner, after])).rows
const columns = async (id = device) =>
  (await db.query("SELECT server_disk,to_char(tunnel_active_at AT TIME ZONE 'UTC','YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') tunnel_active_at,capabilities FROM identity.gugu_devices WHERE device_id=$1", [id])).rows[0]
const setCaps = (value: unknown) => db.query('UPDATE identity.gugu_devices SET capabilities=$2::jsonb WHERE device_id=$1', [device, JSON.stringify(value)])

beforeAll(async () => {
  const url = new URL(process.env.GUGU_INTEGRATION_DATABASE_URL ?? '')
  if (!['postgres:', 'postgresql:'].includes(url.protocol) || !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)) {
    throw new Error('Device host state tests require disposable loopback PostgreSQL')
  }
  db = new Client({ connectionString: url.href })
  await db.connect()
})
afterAll(async () => { await db?.end() })
beforeEach(async () => {
  await db.query(BEGIN_READING_REVISIONS)
  owner = randomUUID(); device = `host-state-${randomUUID()}`
  await db.query("INSERT INTO auth.users(id,email,raw_app_meta_data,raw_user_meta_data) VALUES($1,$2,'{}','{}')", [owner, `${owner}@host-state.invalid`])
  await db.query("INSERT INTO identity.users(id,type,display_name) VALUES($1,'human','Host state fixture') ON CONFLICT(id) DO NOTHING", [owner])
  await db.query(`INSERT INTO identity.gugu_devices(device_id,user_id,label,hostname,platform,status,capabilities)
    VALUES($1,$2,'Host state fixture','fixture','linux','online',$3::jsonb)`,
  [device, owner, JSON.stringify(caps({ server_disk: { free_bytes: 2 * GiB, total_bytes: 8 * GiB }, tunnel_active_at: '2026-12-19T01:00:00.000Z' }))])
})
afterEach(async () => { await db?.query('ROLLBACK') })

describe('transition copy from capabilities', () => {
  it('copies both keys on insert and leaves capabilities unchanged', async () => {
    expect(await columns()).toEqual({
      server_disk: { free_bytes: 2 * GiB, total_bytes: 8 * GiB },
      tunnel_active_at: '2026-12-19T01:00:00.000Z',
      capabilities: caps({ server_disk: { free_bytes: 2 * GiB, total_bytes: 8 * GiB }, tunnel_active_at: '2026-12-19T01:00:00.000Z' }),
    })
  })

  it('copies a changed tunnel_active_at without publishing a revision', async () => {
    const before = await head()
    await setCaps(caps({ server_disk: { free_bytes: 2 * GiB, total_bytes: 8 * GiB }, tunnel_active_at: '2026-12-19T02:00:00.000Z' }))
    expect((await columns()).tunnel_active_at).toBe('2026-12-19T02:00:00.000Z')
    expect(await revisions(before)).toEqual([])
  })

  it('never overwrites a column write with an unchanged or absent capabilities key', async () => {
    await db.query("UPDATE identity.gugu_devices SET tunnel_active_at='2026-12-19T03:00:00Z',server_disk=$2::jsonb WHERE device_id=$1",
      [device, JSON.stringify({ free_bytes: 3 * GiB, total_bytes: 8 * GiB })])
    await setCaps(caps({ server_disk: { free_bytes: 2 * GiB, total_bytes: 8 * GiB }, tunnel_active_at: '2026-12-19T01:00:00.000Z', runtimes: ['codex', 'claude'] }))
    await setCaps(caps())
    expect(await columns()).toMatchObject({ server_disk: { free_bytes: 3 * GiB, total_bytes: 8 * GiB }, tunnel_active_at: '2026-12-19T03:00:00.000Z' })
  })

  it.each([[null, null], ['not a time', null], [[], null]])('clears the column for a malformed copied value: %j', async (bad) => {
    await setCaps(caps({ server_disk: bad, tunnel_active_at: bad }))
    expect(await columns()).toMatchObject({ server_disk: null, tunnel_active_at: null })
  })
})

describe('revisions read the disk column', () => {
  it('revises on a column write that enters and leaves low disk, not within a state', async () => {
    const before = await head()
    const write = (free: number) => db.query('UPDATE identity.gugu_devices SET server_disk=$2::jsonb WHERE device_id=$1', [device, JSON.stringify({ free_bytes: free, total_bytes: 8 * GiB })])
    await write(2 * GiB + 1)
    await write(GiB - 1)
    await write(GiB - 2)
    await write(GiB)
    expect(await revisions(before)).toEqual([{ event: 'device_changed' }, { event: 'device_changed' }])
  })

  it('publishes nothing for a tunnel_active_at column write', async () => {
    const before = await head()
    await db.query("UPDATE identity.gugu_devices SET tunnel_active_at=clock_timestamp() WHERE device_id=$1", [device])
    expect(await revisions(before)).toEqual([])
  })

  it('refuses a non-object disk column', async () => {
    await db.query('SAVEPOINT bad_disk')
    await expect(db.query("UPDATE identity.gugu_devices SET server_disk='[]' WHERE device_id=$1", [device])).rejects.toMatchObject({ code: '23514' })
    await db.query('ROLLBACK TO SAVEPOINT bad_disk')
  })
})

describe('registration fields', () => {
  const payload = (overrides: Record<string, unknown> = {}) => ({
    device_id: `host-state-${randomUUID()}`, machine_id: randomUUID(), tier: 'beta',
    label: 'Host state fixture', hostname: 'fixture', platform: 'linux', capabilities: caps(), ...overrides,
  })
  const asOwner = async () => {
    await db.query('SET LOCAL ROLE authenticated')
    await db.query("SELECT set_config('request.jwt.claims',$1,true)", [JSON.stringify({ sub: owner, role: 'authenticated' })])
  }
  const register = (input: unknown) => db.query('SELECT identity.register_gugu_device($1::jsonb) result', [JSON.stringify(input)])
  const rejected = async (input: unknown) => {
    await db.query('SAVEPOINT refused')
    await expect(register(input)).rejects.toMatchObject({ code: '22023' })
    await db.query('ROLLBACK TO SAVEPOINT refused')
  }

  it('writes both columns on insert and update, and keeps them when the keys are absent', async () => {
    await asOwner()
    const input = payload({ server_disk: { free_bytes: 5, total_bytes: 10 }, tunnel_active_at: '2026-12-19T04:00:00.000Z' })
    await register(input)
    expect(await columns(input.device_id)).toMatchObject({ server_disk: { free_bytes: 5, total_bytes: 10 }, tunnel_active_at: '2026-12-19T04:00:00.000Z', capabilities: caps() })
    await register({ ...input, server_disk: { free_bytes: 6, total_bytes: 10 }, tunnel_active_at: '2026-12-19T05:00:00.000Z' })
    expect(await columns(input.device_id)).toMatchObject({ server_disk: { free_bytes: 6, total_bytes: 10 }, tunnel_active_at: '2026-12-19T05:00:00.000Z' })
    const { server_disk: _disk, tunnel_active_at: _tunnel, ...withoutState } = input
    await register(withoutState)
    expect(await columns(input.device_id)).toMatchObject({ server_disk: { free_bytes: 6, total_bytes: 10 }, tunnel_active_at: '2026-12-19T05:00:00.000Z' })
    await register({ ...withoutState, server_disk: null, tunnel_active_at: null })
    expect(await columns(input.device_id)).toMatchObject({ server_disk: null, tunnel_active_at: null })
  })

  it.each([
    { server_disk: [] }, { server_disk: 'full' }, { tunnel_active_at: 12 }, { tunnel_active_at: 'not a time' },
    { reserve_only: true, capabilities: { host_kind: 'server' }, server_disk: { free_bytes: 1, total_bytes: 2 } },
    { reserve_only: true, capabilities: { host_kind: 'server' }, tunnel_active_at: '2026-12-19T04:00:00Z' },
  ])('refuses %j', async (overrides) => {
    await asOwner()
    await rejected(payload(overrides))
  })
})

describe('device list', () => {
  const listed = async () => (await db.query('SELECT identity.device_list_capabilities(d) c FROM identity.gugu_devices d WHERE device_id=$1', [device])).rows[0].c
  const writeColumn = (value: unknown) => db.query('UPDATE identity.gugu_devices SET server_disk=$2::jsonb WHERE device_id=$1', [device, value === null ? null : JSON.stringify(value)])

  it('carries the disk a server writes to the column, under the key it had in capabilities', async () => {
    await setCaps(caps())
    await writeColumn({ free_bytes: 3 * GiB, total_bytes: 8 * GiB })
    expect(await listed()).toEqual(caps({ server_disk: { free_bytes: 3 * GiB, total_bytes: 8 * GiB } }))
    expect((await columns()).capabilities).toEqual(caps())
  })

  it('reads the column over a value an earlier server left in capabilities', async () => {
    await writeColumn({ free_bytes: GiB, total_bytes: 8 * GiB })
    expect((await listed()).server_disk).toEqual({ free_bytes: GiB, total_bytes: 8 * GiB })
  })

  it('still carries what an earlier server writes into capabilities, and nothing for an unread disk', async () => {
    await setCaps(caps({ server_disk: { free_bytes: 4 * GiB, total_bytes: 8 * GiB } }))
    expect((await listed()).server_disk).toEqual({ free_bytes: 4 * GiB, total_bytes: 8 * GiB })
    await setCaps(caps())
    await writeColumn(null)
    expect(await listed()).toEqual(caps())
  })
})

describe('rollback', () => {
  it('restores registration, the capabilities disk revision and the table without the columns', async () => {
    const before = (await db.query("SELECT md5(pg_get_functiondef('identity.register_gugu_device(jsonb)'::regprocedure)) h")).rows[0].h
    await rewindLaterReleases(db, { through: 'rollback-device-host-state-columns.sql' })
    expect((await db.query("SELECT column_name FROM information_schema.columns WHERE table_schema='identity' AND table_name='gugu_devices' AND column_name IN ('server_disk','tunnel_active_at')")).rows).toEqual([])
    expect((await db.query("SELECT 1 FROM pg_trigger WHERE tgname='gugu_devices_copy_host_state'")).rows).toEqual([])
    const definition = (await db.query("SELECT pg_get_functiondef('identity.register_gugu_device(jsonb)'::regprocedure) d")).rows[0].d as string
    expect(definition).not.toContain('server_disk')
    expect(definition).not.toContain('tunnel_active_at')
    expect((await db.query("SELECT md5($1) h", [definition])).rows[0].h).not.toBe(before)
    // The predecessor trigger again reads the disk from capabilities.
    const head0 = await head()
    await setCaps(caps({ server_disk: { free_bytes: 2 * GiB + 1, total_bytes: 8 * GiB }, tunnel_active_at: '2026-12-19T01:00:00.000Z' }))
    expect(await revisions(head0)).toEqual([])
    await setCaps(caps({ server_disk: { free_bytes: GiB - 1, total_bytes: 8 * GiB }, tunnel_active_at: '2026-12-19T01:00:00.000Z' }))
    expect(await revisions(head0)).toEqual([{ event: 'device_changed' }])
  })
})
