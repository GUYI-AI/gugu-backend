import { randomUUID } from 'node:crypto'
import { Client, type QueryResultRow } from 'pg'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { BEGIN_READING_REVISIONS } from '../../support/revisionTransaction'

const roomBorn = '2026-01-01T12:00:00.123456+00:00'
const joined = '2026-01-03T12:00:00.234567+00:00'
const anchorSent = '2026-01-04T12:00:00.345678+00:00'
const topicBorn = '2026-01-07T12:00:00.456789+00:00'

let db: Client
let owner: string, creator: string, outsider: string, agent: string, source: string, foreign: string, topic: string
let anchor: string, dm: string

async function asAccount<Row extends QueryResultRow>(account: string, sql: string, params: string[]): Promise<Row[]> {
  await db.query('SAVEPOINT actor_rpc')
  try {
    await db.query('SET LOCAL ROLE authenticated')
    await db.query("SELECT set_config('request.jwt.claims',$1,true)", [JSON.stringify({ sub: account, role: 'authenticated' })])
    return (await db.query<Row>(sql, params)).rows
  } finally {
    await db.query('ROLLBACK TO SAVEPOINT actor_rpc')
    await db.query('RELEASE SAVEPOINT actor_rpc')
  }
}

beforeAll(async () => {
  const url = new URL(process.env.GUGU_INTEGRATION_DATABASE_URL ?? '')
  if (!['postgres:', 'postgresql:'].includes(url.protocol) || !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)) {
    throw new Error('Actor tool timestamp projections require a disposable loopback database')
  }
  db = new Client({ connectionString: url.href })
  await db.connect()
})
afterAll(async () => { await db?.end() })
beforeEach(async () => {
  await db.query(BEGIN_READING_REVISIONS)
  ;[owner, creator, outsider, agent, source, foreign, topic, anchor, dm] = Array.from({ length: 9 }, randomUUID)
  for (const id of [owner, creator, outsider]) {
    await db.query(`INSERT INTO auth.users (id,aud,role,email,raw_app_meta_data,raw_user_meta_data,created_at,updated_at)
      VALUES ($1,'authenticated','authenticated',$2,'{}','{}',now(),now())`, [id, `${id}@actor-tool-time.invalid`])
  }
  const device = 'actor-tool-time-' + owner
  await db.query(`INSERT INTO identity.gugu_devices (device_id,user_id,label,hostname,platform)
    VALUES ($1,$2,'fixture','fixture','linux')`, [device, owner])
  await db.query(`INSERT INTO identity.users (id,type,display_name,owner_user_id,device_id)
    VALUES ($1,'agent','Fixture agent',$2,$3)`, [agent, owner, device])
  await db.query(`INSERT INTO chat.chats (id,kind,name,creator_user_id,created_at)
    VALUES ($1,'group','Actor group',$2,$3),($4,'group','Foreign group',$5,$3),($6,'dm','Fixture DM',$7,$3)`,
  [source, creator, roomBorn, foreign, outsider, dm, owner])
  await db.query(`INSERT INTO chat.chat_members (chat_id,user_id,role)
    VALUES ($1,$2,'owner'),($1,$3,'member'),($4,$5,'owner'),($6,$3,'member'),($6,$7,'owner')`,
  [source, creator, agent, foreign, outsider, dm, owner])
  await db.query("UPDATE chat.chat_members SET joined_at=$3, listen_mode='passive' WHERE chat_id=$1 AND user_id=$2", [source, agent, joined])
  await db.query(`INSERT INTO chat.messages (id,chat_id,sender_user_id,content,created_at)
    VALUES ($1,$2,$3,'Earlier source message',$4)`, [anchor, source, creator, anchorSent])
  await db.query(`INSERT INTO chat.chats (id,kind,name,creator_user_id,source_chat_id,source_message_id,created_at)
    VALUES ($1,'topic','Later topic',$2,$3,$4,$5)`, [topic, creator, source, anchor, topicBorn])
  await db.query(`INSERT INTO chat.chat_members (chat_id,user_id,role) VALUES ($1,$2,'owner')`, [topic, creator])
  await db.query("SET LOCAL TIME ZONE 'UTC'")
})
afterEach(async () => { await db.query('ROLLBACK') })

type Wire = { row: Record<string, unknown> }
describe('Existing actor RPC timestamp projections', () => {
  it('adds only the active join timestamp without opening the owner-only or foreign rosters', async () => {
    const sql = 'SELECT to_jsonb(r) AS row FROM chat.list_member_ids($1,$2) r'
    const rows = await asAccount<Wire>(owner, sql, [source, agent])
    expect(rows.find(({ row }) => row.user_id === agent)?.row).toEqual({
      user_id: agent, role: 'member', listen_mode: 'passive', joined_at: joined,
    })
    // A chat the actor is not in is refused (20261220150000), not answered with no member; a caller who cannot read it
    // either is not told its name.
    await expect(asAccount(outsider, sql, [source, outsider])).rejects.toThrow('You cannot read this chat: it does not exist, or you are not a member of it.')
    await expect(asAccount(owner, sql, [foreign, agent])).rejects.toThrow('You cannot read this chat: it does not exist, or you are not a member of it.')
    await expect(asAccount(outsider, sql, [source, agent])).rejects.toThrow('Not allowed to act as')
  })

  it('returns the creation instant for the authorized group and no creation time for DMs or outsiders', async () => {
    const sql = 'SELECT to_jsonb(r) AS row FROM chat.list_my_chats_as($1) r'
    const rows = await asAccount<Wire>(owner, sql, [agent])
    expect(rows.map(({ row }) => row.chat_id)).toEqual([source, dm])
    expect(rows[0]?.row).toMatchObject({ kind: 'group', created_at: roomBorn, last_message_at: anchorSent })
    expect(rows[1]?.row).toMatchObject({ kind: 'dm', created_at: null })
    expect((await asAccount<Wire>(owner, sql, [owner])).map(({ row }) => row.chat_id)).not.toContain(source)
    await expect(asAccount(outsider, sql, [agent])).rejects.toThrow('Not allowed to act as')
  })

  it('preserves the existing human-only failure preview and Agent topic count', async () => {
    // Permit the reader in this topic via its source. The other cases retain the Agent-only source seat.
    await db.query(`INSERT INTO chat.chat_members (chat_id,user_id,role) VALUES ($1,$2,'member'),($3,$4,'member')`,
      [source, owner, topic, agent])
    const counts = 'SELECT message_count::integer AS message_count FROM chat.list_topics_of_chat($1,$2,$3)'
    const agentBefore = (await asAccount<{ message_count: number }>(owner, counts, [source, agent, topic]))[0]!.message_count
    const humanBefore = (await asAccount<{ message_count: number }>(creator, counts, [source, creator, topic]))[0]!.message_count
    const groupFailure = randomUUID()
    const topicFailure = randomUUID()
    await db.query(`INSERT INTO chat.messages (id,chat_id,sender_user_id,content,content_type,client_message_id)
      VALUES ($1,$2,$3,'normal group message','text',$1),
             ($4,$5,$3,'normal topic message','text',$4),
             ($6,$2,$7,'human-only group status','system',$8),
             ($9,$5,$3,'human-only topic status','system',$10)`,
    [randomUUID(), source, creator, randomUUID(), topic, groupFailure, agent,
      `turn-failure:${groupFailure}:network`, topicFailure, `turn-failure:${topicFailure}:network`])

    const previews = 'SELECT last_message_preview FROM chat.list_my_chats_as($1) WHERE chat_id=$2'
    expect(await asAccount(owner, previews, [agent, source])).toEqual([{ last_message_preview: 'normal group message' }])
    expect(await asAccount(creator, previews, [creator, source])).toEqual([{ last_message_preview: 'human-only group status' }])

    expect(await asAccount(owner, counts, [source, agent, topic])).toEqual([{ message_count: agentBefore + 1 }])
    expect(await asAccount(creator, counts, [source, creator, topic])).toEqual([{ message_count: humanBefore + 2 }])
    const content = `SELECT content FROM chat.message_history_as($1,$2,NULL,NULL,20)
      WHERE content IN ('normal topic message','human-only topic status')`
    expect(await asAccount(owner, content, [topic, agent])).toEqual([{ content: 'normal topic message' }])
    expect(await asAccount(creator, content, [topic, creator])).toEqual(expect.arrayContaining([
      { content: 'normal topic message' }, { content: 'human-only topic status' },
    ]))
  })

  it('keeps source authorization and the same focused topic lookup, returning the topic rather than anchor time', async () => {
    const sql = 'SELECT to_jsonb(r) AS row FROM chat.list_topics_of_chat($1,$2,$3) r'
    const visible = await asAccount<Wire>(owner, sql, [source, agent, topic])
    expect(visible).toEqual([{ row: expect.objectContaining({
      chat_id: topic, source_message_id: anchor, created_at: topicBorn, is_participant: false,
    }) }])
    await expect(asAccount(outsider, sql, [source, outsider, topic])).rejects.toThrow('You cannot read this chat: it does not exist, or you are not a member of it.')
    expect(await asAccount(creator, sql, [source, creator, foreign])).toEqual([])
    await expect(asAccount(outsider, sql, [source, agent, topic])).rejects.toThrow('Not allowed to act as')
  })
})
