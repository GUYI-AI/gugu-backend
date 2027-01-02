/**
 * hooks.agent_access is the one answer to who may open an agent's private conversation, and chat.get_or_create_dm asks
 * it. The first block states what opening does for the owner and for someone else; it holds both with and without the
 * release, apart from the refusal's hint. The second replaces the hook inside a rolled-back transaction.
 *
 * Only against a disposable loopback database.
 */
import { randomUUID } from 'node:crypto'
import { Client } from 'pg'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'

let db: Client
let owner: string, other: string, agent: string

beforeAll(async () => {
  const url = new URL(process.env.GUGU_INTEGRATION_DATABASE_URL ?? '')
  if (!['postgres:', 'postgresql:'].includes(url.protocol) || !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)
    || url.searchParams.getAll('host').some(host => !host.startsWith('/'))) {
    throw new Error('agentAccess requires a disposable loopback database')
  }
  db = new Client({ connectionString: url.href })
  await db.connect()
})
afterAll(async () => { await db?.end() })

beforeEach(async () => {
  await db.query('BEGIN')
  ;[owner, other, agent] = [randomUUID(), randomUUID(), randomUUID()]
  for (const uid of [owner, other]) {
    await db.query(`INSERT INTO auth.users(id,aud,role,email,raw_app_meta_data,raw_user_meta_data,created_at,updated_at)
      VALUES ($1,'authenticated','authenticated',$2,'{}','{}',now(),now())`, [uid, uid + '@agent-access.invalid'])
    await db.query(`INSERT INTO identity.users(id,type,display_name) VALUES ($1,'human',$2)
      ON CONFLICT (id) DO NOTHING`, [uid, 'person-' + uid.slice(0, 8)])
  }
  const device = randomUUID()
  await db.query(`INSERT INTO identity.gugu_devices(device_id,user_id,machine_id,label,hostname,platform,status)
    VALUES ($1,$2,$3,'access','access','linux','online')`, [device, owner, randomUUID()])
  await db.query(`INSERT INTO identity.users(id,type,display_name,owner_user_id,device_id,desired_status)
    VALUES ($1,'agent','access',$2,$3,'online')`, [agent, owner, device])
})
afterEach(async () => {
  try { await db.query('RESET ROLE') } finally { await db.query('ROLLBACK') }
})

/** What opening the private chat does for one signed-in person. */
async function open(uid: string): Promise<{ opened: boolean; refusal?: string; hint?: string }> {
  await db.query('SAVEPOINT call')
  try {
    await db.query('SET LOCAL ROLE authenticated')
    await db.query("SELECT set_config('request.jwt.claims',$1,true)", [JSON.stringify({ sub: uid, role: 'authenticated' })])
    const { rows } = await db.query('SELECT chat.open_dm($1) AS chat', [agent])
    return { opened: Boolean(rows[0]?.chat) }
  } catch (error) {
    const { message, hint } = error as Error & { hint?: string }
    return { opened: false, refusal: message, hint }
  } finally {
    await db.query('ROLLBACK TO SAVEPOINT call')
  }
}

const refused = {
  opened: false, refusal: 'Cannot open a DM with an agent you do not own; use the shared group', hint: 'dm_agent_not_open',
}
const answer = (sql: string) => db.query(`CREATE OR REPLACE FUNCTION hooks.agent_access(p_person text, p_agent text)
  RETURNS boolean LANGUAGE sql STABLE SET search_path = pg_catalog AS $$ SELECT ${sql} $$`)

/** What one signed-in person reads of the agent in identity.directory. */
async function read(uid: string): Promise<unknown> {
  await db.query('SET LOCAL ROLE authenticated')
  await db.query("SELECT set_config('request.jwt.claims',$1,true)", [JSON.stringify({ sub: uid, role: 'authenticated' })])
  const { rows } = await db.query('SELECT display_name, openable FROM identity.directory WHERE id = $1', [agent])
  await db.query('RESET ROLE')
  return rows[0]
}

describe('the same outcomes as before', () => {
  it('opens for the owner and refuses everyone else', async () => {
    expect(await open(owner)).toEqual({ opened: true })
    expect(await open(other)).toEqual(refused)
  })
})

describe('the identity a client reads says whether it may open it', () => {
  it('is the hook\'s answer for the reader, under the table\'s own row rules', async () => {
    // An agent's row reaches only people it has to do with: the view keeps that.
    expect(await read(other)).toBeUndefined()
    await db.query("INSERT INTO identity.friend_requests(sender_id,receiver_id,status) VALUES ($1,$2,'pending')", [other, agent])
    expect(await read(other)).toEqual({ display_name: 'access', openable: false })
    expect(await read(owner)).toEqual({ display_name: 'access', openable: true })
    await answer(`p_person = '${other}'`)
    expect(await read(other)).toEqual({ display_name: 'access', openable: true })
    expect(await read(owner)).toEqual({ display_name: 'access', openable: false })
  })
})

describe('opening asks hooks.agent_access', () => {
  it('opens for whoever the hook allows', async () => {
    await answer(`p_person = '${other}' AND p_agent = '${agent}'`)
    expect(await open(other)).toEqual({ opened: true })
    expect(await open(owner)).toEqual(refused)
  })

  it.each(['false', 'NULL::boolean'])('refuses the owner too when the hook answers %s', async (value) => {
    await answer(value)
    expect(await open(owner)).toEqual(refused)
  })
})
