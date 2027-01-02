/**
 * The 'team' joining mode: the people of the group's organization get in directly, everyone else asks.
 *
 * Who the organization's people are is hooks.group_teammate; the second block replaces it the way a deployment with
 * organizations does, with the listed accounts as one organization.
 *
 * Only against a disposable loopback database.
 */
import { randomInt, randomUUID } from 'node:crypto'
import { Client } from 'pg'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'

let db: Client
let boss: string, mate: string, outsider: string, room: string, token: string, publicId: number

beforeAll(async () => {
  const url = new URL(process.env.GUGU_INTEGRATION_DATABASE_URL ?? '')
  if (!['postgres:', 'postgresql:'].includes(url.protocol) || !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)
    || url.searchParams.getAll('host').some(host => !host.startsWith('/'))) {
    throw new Error('teamJoinMode requires a disposable loopback database')
  }
  db = new Client({ connectionString: url.href })
  await db.connect()
})
afterAll(async () => { await db?.end() })

beforeEach(async () => {
  await db.query('BEGIN')
  ;[boss, mate, outsider, room, token] = Array.from({ length: 5 }, () => randomUUID())
  publicId = randomInt(1_000_000_000, 2_000_000_000)
  for (const uid of [boss, mate, outsider]) {
    await db.query(`INSERT INTO auth.users(id,aud,role,email,raw_app_meta_data,raw_user_meta_data,created_at,updated_at)
      VALUES ($1,'authenticated','authenticated',$2,'{}','{}',now(),now())`, [uid, uid + '@team-join.invalid'])
    await db.query(`INSERT INTO identity.users(id,type,display_name) VALUES ($1,'human','person')
      ON CONFLICT (id) DO NOTHING`, [uid])
  }
  await db.query(`INSERT INTO chat.chats(id,kind,name,creator_user_id,public_id,join_token,is_discoverable)
    VALUES ($1,'group',$2,$3,$4,$5,true)`, [room, 'team-join-' + publicId, boss, publicId, token])
  await db.query(`INSERT INTO chat.chat_members(chat_id,user_id,role) VALUES ($1,$2,'owner')`, [room, boss])
})
afterEach(async () => {
  try { await db.query('RESET ROLE') } finally { await db.query('ROLLBACK') }
})

/** One call as a signed-in person, kept. */
async function as(uid: string, sql: string, params: unknown[] = []) {
  await db.query('SET LOCAL ROLE authenticated')
  await db.query("SELECT set_config('request.jwt.claims',$1,true)", [JSON.stringify({ sub: uid, role: 'authenticated' })])
  const { rows } = await db.query(sql, params)
  await db.query('RESET ROLE')
  await db.query("SELECT set_config('request.jwt.claims','',true)")
  return rows
}
async function refusal(run: () => Promise<unknown>) {
  await db.query('SAVEPOINT denied')
  try { await run(); return 'accepted' }
  catch (error) { return (error as Error).message }
  finally { await db.query('ROLLBACK TO SAVEPOINT denied') }
}

const choose = (mode: string, who = boss) =>
  as(who, 'SELECT chat.update_group_as($1,$2,$3) AS info', [room, JSON.stringify({ join_mode: mode }), who])
const info = async () => (await as(boss, 'SELECT chat.group_info_as($1,$2) AS info', [room, boss]))[0].info
const looked = async (who: string) =>
  (await as(who, 'SELECT join_mode FROM chat.lookup_public_group($1)', [publicId]))[0].join_mode
const searched = async (who: string) =>
  (await as(who, 'SELECT join_mode FROM chat.search_discoverable_groups($1)', ['team-join-' + publicId]))[0].join_mode
const join = (who: string) => as(who, 'SELECT chat_id FROM chat.join_public_group($1,$2)', [publicId, token])
const byLink = async (who: string) =>
  (await as(who, 'SELECT chat.request_group_join($1,$2) AS status', [publicId, token]))[0].status
const byNumber = async (who: string) =>
  (await as(who, 'SELECT chat.request_group_join_by_id($1) AS status', [publicId]))[0].status
const seated = async (who: string) =>
  (await db.query('SELECT 1 FROM chat.active_members WHERE chat_id=$1 AND user_id=$2', [room, who])).rowCount === 1

describe('without an extension no group belongs to an organization', () => {
  it('cannot choose it, and says so to the settings screen', async () => {
    expect(await refusal(() => choose('team'))).toBe('invalid_join_mode')
    expect(await info()).toMatchObject({ team_group: false, join_mode: 'approval' })
  })

  it('admits a group that holds it as approval does', async () => {
    await db.query(`UPDATE chat.chats SET join_mode='team' WHERE id=$1`, [room])
    for (const who of [mate, outsider]) {
      expect(await looked(who)).toBe('approval')
      expect(await searched(who)).toBe('approval')
      expect(await refusal(() => join(who))).toBe('group_join_requires_approval')
      expect(await byLink(who)).toBe('pending')
      expect(await seated(who)).toBe(false)
    }
  })

  it('answers the three other modes as they are', async () => {
    for (const mode of ['open', 'approval', 'invite_only']) {
      await choose(mode)
      expect(await looked(outsider)).toBe(mode)
      expect(await searched(outsider)).toBe(mode)
    }
  })
})

describe('in an organization\'s group', () => {
  beforeEach(async () => {
    await db.query('CREATE TEMP TABLE organization(account text PRIMARY KEY) ON COMMIT DROP')
    await db.query('INSERT INTO organization VALUES ($1),($2)', [boss, mate])
    await db.query('GRANT SELECT ON organization TO PUBLIC')
    await db.query(`CREATE OR REPLACE FUNCTION hooks.group_teammate(p_chat_id text, p_user_id text) RETURNS boolean
      LANGUAGE sql STABLE SET search_path TO 'pg_catalog' AS $$
        SELECT CASE WHEN EXISTS (SELECT 1 FROM chat.chats c JOIN pg_temp.organization o ON o.account=c.creator_user_id
                                  WHERE c.id=p_chat_id)
               THEN EXISTS (SELECT 1 FROM pg_temp.organization WHERE account=p_user_id) END $$`)
  })

  it('offers the choice and keeps it', async () => {
    expect(await info()).toMatchObject({ team_group: true })
    expect((await choose('team'))[0].info).toMatchObject({ team_group: true, join_mode: 'team' })
    expect((await db.query('SELECT invite_link_enabled FROM chat.chats WHERE id=$1', [room])).rows)
      .toEqual([{ invite_link_enabled: true }])
  })

  it('lets its own people walk in', async () => {
    await choose('team')
    expect(await looked(mate)).toBe('open')
    expect(await searched(mate)).toBe('open')
    await join(mate)
    expect(await seated(mate)).toBe(true)
  })

  it('lets its own people in from a link request too', async () => {
    await choose('team')
    expect(await byLink(mate)).toBe('joined')
    expect(await seated(mate)).toBe(true)
  })

  it('has everyone else ask', async () => {
    await choose('team')
    expect(await looked(outsider)).toBe('approval')
    expect(await searched(outsider)).toBe('approval')
    expect(await refusal(() => join(outsider))).toBe('group_join_requires_approval')
    expect(await byLink(outsider)).toBe('pending')
    expect(await byNumber(outsider)).toBe('pending')
    expect(await seated(outsider)).toBe(false)
  })

  it('leaves a request by group number a request, as the open mode does', async () => {
    await choose('team')
    expect(await byNumber(mate)).toBe('pending')
  })

  it('holds the other three modes to everyone alike', async () => {
    await choose('approval')
    expect(await refusal(() => join(mate))).toBe('group_join_requires_approval')
    await choose('invite_only')
    expect(await refusal(() => join(mate))).toBe('group_invite_only')
    await choose('open')
    await join(outsider)
    expect(await seated(outsider)).toBe(true)
  })

  it('stops offering and admitting when the group passes to someone outside', async () => {
    await choose('team')
    await db.query('UPDATE chat.chats SET creator_user_id=$2 WHERE id=$1', [room, outsider])
    expect(await looked(mate)).toBe('approval')
    expect((await info()).team_group).toBe(false)
  })
})
