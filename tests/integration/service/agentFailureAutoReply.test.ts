import { randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'

/**
 * An agent's automatic failure reply switch (identity.users.failure_auto_reply): on by default, switched by the agent's
 * owner with the ordinary row update, not by anyone else. Runs as authenticated with real JWT claims; each case rolls back.
 */

interface DatabaseClient {
  connect(): Promise<void>
  end(): Promise<void>
  query<Row = never>(sql: string, values?: unknown[]): Promise<{ rows: Row[]; rowCount: number | null }>
}
const { Client } = createRequire(import.meta.url)('pg') as {
  Client: new (config: { connectionString: string }) => DatabaseClient
}

let database: DatabaseClient
let alice: string
let bob: string
let agent: string

async function asUser(id: string) {
  await database.query('SET LOCAL role TO authenticated')
  await database.query("SELECT set_config('request.jwt.claims', $1, true)", [JSON.stringify({ sub: id, role: 'authenticated' })])
}
async function autoReply(id: string) {
  await database.query('RESET role')
  const { rows } = await database.query<{ failure_auto_reply: boolean }>('SELECT failure_auto_reply FROM identity.users WHERE id = $1', [id])
  return rows[0]?.failure_auto_reply
}
async function setAutoReply(as: string, value: boolean) {
  await asUser(as)
  const { rowCount } = await database.query('UPDATE identity.users SET failure_auto_reply = $2 WHERE id = $1 AND type = \'agent\'', [agent, value])
  return rowCount
}

beforeAll(async () => {
  const url = new URL(process.env.GUGU_INTEGRATION_DATABASE_URL ?? '')
  if (!['postgres:', 'postgresql:'].includes(url.protocol) || !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) {
    throw new Error('agentFailureAutoReply.test requires a loopback PostgreSQL database')
  }
  database = new Client({ connectionString: url.href })
  await database.connect()
})
afterAll(async () => { await database?.end() })
beforeEach(async () => {
  await database.query('BEGIN')
  alice = randomUUID(); bob = randomUUID(); agent = randomUUID()
  for (const id of [alice, bob]) {
    await database.query(`INSERT INTO auth.users (id,aud,role,email,raw_app_meta_data,raw_user_meta_data,created_at,updated_at)
      VALUES ($1,'authenticated','authenticated',$2,'{"provider":"email","providers":["email"]}','{}',now(),now())`,
    [id, `${id}@failure-auto-reply-fixture.invalid`])
  }
  await database.query(`INSERT INTO identity.users (id, type, display_name) VALUES ($1,'human','Alice'),($2,'human','Bob')
    ON CONFLICT (id) DO UPDATE SET display_name = EXCLUDED.display_name`, [alice, bob])
  const device = `failure-auto-reply-${alice}`
  await database.query(`INSERT INTO identity.gugu_devices(device_id,user_id,label,hostname,platform) VALUES ($1,$2,'fixture','fixture','linux')`, [device, alice])
  await database.query(`INSERT INTO identity.users (id, type, display_name, owner_user_id, device_id) VALUES ($1,'agent','Alice Agent',$2,$3)`, [agent, alice, device])
})
afterEach(async () => {
  if (!database) return
  try {
    await database.query('SET CONSTRAINTS ALL IMMEDIATE')
  } finally {
    await database.query('ROLLBACK')
  }
})

describe('identity.users.failure_auto_reply', () => {
  it('is on for a new agent and readable by its host (the owner)', async () => {
    await asUser(alice)
    const { rows } = await database.query<{ failure_auto_reply: boolean }>('SELECT failure_auto_reply FROM identity.users WHERE id = $1', [agent])
    expect(rows).toEqual([{ failure_auto_reply: true }])
  })

  it('the owner switches it off and on', async () => {
    expect(await setAutoReply(alice, false)).toBe(1)
    expect(await autoReply(agent)).toBe(false)
    expect(await setAutoReply(alice, true)).toBe(1)
    expect(await autoReply(agent)).toBe(true)
  })

  it('anyone else changes nothing', async () => {
    expect(await setAutoReply(bob, false)).toBe(0)
    expect(await autoReply(agent)).toBe(true)
  })
})
