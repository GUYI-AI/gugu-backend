import { randomUUID } from 'node:crypto'
import pg from 'pg'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { BEGIN_READING_REVISIONS, FLUSH_REVISIONS } from '../../support/revisionTransaction'

// 20261128153500: chat_meta_changed names a group or topic whenever a setting group_info_as answers changes, so clients
// can keep group settings until it arrives instead of re-reading them on every chat open.
const url = process.env.GUGU_INTEGRATION_DATABASE_URL ?? ''
let db: pg.Client

// The people (and agents) this case made: it clears only their account log rows, never rows other suites committed.
// A whole-table delete locked those shared rows too and deadlocked with the same delete in a concurrent suite.
let made: string[] = []
async function humans(count: number) {
  const ids = Array.from({ length: count }, () => randomUUID()).sort()
  made.push(...ids)
  await db.query(`INSERT INTO auth.users(id,email) SELECT id::uuid, id||'@meta-event.invalid' FROM unnest($1::text[]) id`, [ids])
  await db.query(`INSERT INTO identity.users(id,type,display_name) SELECT id,'human','Meta event' FROM unnest($1::text[]) id
    ON CONFLICT(id) DO NOTHING`, [ids])
  return ids
}
async function seat(chat: string, owner: string, members: string[]) {
  await db.query(`INSERT INTO chat.chat_members(chat_id,user_id,role)
    SELECT $1,id,CASE WHEN id=$2 THEN 'owner' ELSE 'member' END FROM unnest($3::text[]) id`, [chat, owner, [owner, ...members]])
}
async function clear() {
  await db.query(FLUSH_REVISIONS)
  await db.query('DELETE FROM chat.account_revisions WHERE user_id = ANY($1)', [made])
}
async function told(chat: string) {
  await db.query(FLUSH_REVISIONS)
  const { rows } = await db.query(`SELECT DISTINCT user_id FROM chat.account_revisions
    WHERE event='chat_meta_changed' AND resource_key->>'chat_id'=$1 AND NOT tombstone ORDER BY user_id`, [chat])
  return rows.map(row => row.user_id as string)
}

beforeAll(async () => {
  if (!['127.0.0.1', 'localhost', '[::1]'].includes(new URL(url).hostname)) throw Error('Meta event tests require an owned loopback database')
  db = new pg.Client({ connectionString: url }); await db.connect()
})
afterAll(async () => { await db?.end() })
beforeEach(async () => { made = []; await db.query(BEGIN_READING_REVISIONS) })
afterEach(async () => { await db.query('ROLLBACK') })

// Each setting group_info_as reads from the chat row, and a change to it.
const SETTINGS: [string, string][] = [
  ['description', "description='A new description'"],
  ['max_members', 'max_members=CASE WHEN max_members=50 THEN 60 ELSE 50 END'],
  ['allow_member_invite', 'allow_member_invite=NOT allow_member_invite'],
  ['invite_link_enabled', 'invite_link_enabled=NOT invite_link_enabled'],
  ['agent_join_approval', 'agent_join_approval=NOT agent_join_approval'],
  ['join_mode', "join_mode=CASE WHEN join_mode='open' THEN 'approval' ELSE 'open' END"],
  ['hide_history', 'hide_history=NOT hide_history'],
  ['avatar_url', "avatar_url='https://avatars.example.invalid/group.png'"],
  ['is_discoverable', 'is_discoverable=NOT is_discoverable'],
  ['agent_flood_threshold', 'agent_flood_threshold=COALESCE(agent_flood_threshold,5)+1'],
  ['join_token', "join_token='meta-event-token'"],
  ['name', "name='Renamed'"],
  ['group_prompt', "group_prompt='Be brief'"],
]

describe('chat_meta_changed on group settings', () => {
  it.each(SETTINGS)('tells every member of a group when %s changes', async (_column, change) => {
    const [owner, member] = await humans(2)
    const group = randomUUID()
    await db.query("INSERT INTO chat.chats(id,kind,name,creator_user_id) VALUES($1,'group','Meta event',$2)", [group, owner])
    await seat(group, owner!, [member!])
    await clear()
    await db.query(`UPDATE chat.chats SET ${change} WHERE id=$1`, [group])
    expect(await told(group)).toEqual([owner, member].sort())
  })

  it('stays silent for a write that changes no setting, such as a new message preview', async () => {
    const [owner, member] = await humans(2)
    const group = randomUUID()
    await db.query("INSERT INTO chat.chats(id,kind,name,creator_user_id) VALUES($1,'group','Meta event',$2)", [group, owner])
    await seat(group, owner!, [member!])
    await clear()
    await db.query("UPDATE chat.chats SET last_message_preview='hello',last_message_at=now(),description=description WHERE id=$1", [group])
    expect(await told(group)).toEqual([])
  })

  it('tells a topic\'s members when the topic\'s own settings change', async () => {
    const [owner, member, outsider] = await humans(3)
    const group = randomUUID(), topic = randomUUID(), anchor = randomUUID()
    await db.query("INSERT INTO chat.chats(id,kind,name,creator_user_id) VALUES($1,'group','Meta event',$2)", [group, owner])
    await seat(group, owner!, [member!, outsider!])
    await db.query("INSERT INTO chat.messages(id,chat_id,sender_user_id,content) VALUES($1,$2,$3,'anchor')", [anchor, group, owner])
    await db.query("INSERT INTO chat.chats(id,kind,name,creator_user_id,source_chat_id,source_message_id) VALUES($1,'topic','Topic',$2,$3,$4)", [topic, owner, group, anchor])
    await seat(topic, owner!, [member!])
    await clear()
    await db.query('UPDATE chat.chats SET agent_flood_threshold=3 WHERE id=$1', [topic])
    expect(await told(topic)).toEqual([owner, member].sort())
    await clear()
    await db.query("UPDATE chat.chats SET name='Renamed topic' WHERE id=$1", [topic])
    expect(await told(topic)).toEqual([owner, member].sort())
  })
})
