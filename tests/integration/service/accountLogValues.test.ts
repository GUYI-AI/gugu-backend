import { randomUUID } from 'node:crypto'
import pg from 'pg'
import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from 'vitest'
import { BEGIN_READING_REVISIONS, FLUSH_REVISIONS } from '../../support/revisionTransaction'

/**
 * Two account-log entries carry the value they announce, on existing events (no new event type):
 * - an identity's removal: agent_changed {agent_user_id, removed_at} to the audience of a display change, plus the
 *   agent's owner (20261212200508);
 * - an alias edit: friendship_changed / chat_meta_changed with {change: 'alias', alias} (20261212200509);
 * - my contact groups: friendship_changed {change: 'contact_group', group_id, group} once per group a statement touched
 *   (20261212200511).
 */
let db: pg.Client
beforeAll(async () => {
  const url = new URL(process.env.GUGU_INTEGRATION_DATABASE_URL ?? '')
  if (!['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)) throw new Error('accountLogValues requires disposable loopback PostgreSQL')
  db = new pg.Client({ connectionString: url.href })
  await db.connect()
})
beforeEach(async () => { made = []; await db.query(BEGIN_READING_REVISIONS) })
afterEach(async () => { await db.query('ROLLBACK') })
afterAll(async () => { await db?.end() })

// The people (and agents) this case made: it clears only their account log rows, never rows other suites committed.
// A whole-table delete locked those shared rows too and deadlocked with the same delete in a concurrent suite.
let made: string[] = []
async function humans(n: number): Promise<string[]> {
  const ids = Array.from({ length: n }, () => randomUUID()).sort()
  made.push(...ids)
  await db.query("INSERT INTO auth.users(id,email) SELECT id::uuid, id || '@log-values.invalid' FROM unnest($1::text[]) id", [ids])
  await db.query("INSERT INTO identity.users(id,type,display_name) SELECT id,'human','log values' FROM unnest($1::text[]) id ON CONFLICT (id) DO NOTHING", [ids])
  return ids
}
async function agentOf(owner: string): Promise<string> {
  const id = randomUUID(), device = `log-values-${randomUUID()}`
  made.push(id)
  await db.query("INSERT INTO identity.gugu_devices(device_id,user_id,label,hostname,platform) VALUES ($1,$2,'log values','isolated','linux')", [device, owner])
  await db.query("INSERT INTO identity.users(id,type,display_name,owner_user_id,device_id) VALUES ($1,'agent','log values agent',$2,$3)", [id, owner, device])
  return id
}
// Revisions are numbered per person: start each step from an empty log for this case's people (the transaction is
// rolled back).
async function since(): Promise<void> {
  await db.query(FLUSH_REVISIONS)
  await db.query('DELETE FROM chat.account_revisions WHERE user_id = ANY($1)', [made])
}
async function entries(event: string, who: string[]): Promise<Array<{ user_id: string; resource_key: Record<string, unknown> }>> {
  await db.query(FLUSH_REVISIONS)
  // Only this case's people: other suites commit their own entries meanwhile.
  return (await db.query('SELECT user_id,resource_key FROM chat.account_revisions WHERE event=$1 AND user_id=ANY($2) ORDER BY user_id,revision',
    [event, who])).rows
}

it('an identity\'s removal reaches the display-change audience and its owner, with removed_at', async () => {
  const [owner, friend, roommate, stranger, goneFriend] = await humans(5)
  const agent = await agentOf(owner!)
  await db.query('INSERT INTO identity.friendships(user_a_id,user_b_id) VALUES (LEAST($1::text,$2::text),GREATEST($1::text,$2::text))', [agent, friend])
  // A friend removed earlier: the friendship row stays, and the account log would still accept an entry for them.
  await db.query('INSERT INTO identity.friendships(user_a_id,user_b_id) VALUES (LEAST($1::text,$2::text),GREATEST($1::text,$2::text))', [agent, goneFriend])
  await db.query('UPDATE identity.users SET removed_at=now() WHERE id=$1', [goneFriend])
  const g = randomUUID()
  await db.query("INSERT INTO chat.chats(id,kind,name,creator_user_id) VALUES ($1,'group','log values',$2)", [g, roommate])
  await db.query("INSERT INTO chat.chat_members(chat_id,user_id,role) VALUES ($1,$2,'owner'),($1,$3,'member')", [g, roommate, agent])
  // The display-change audience, for comparison: a rename of the same agent.
  await since()
  await db.query("UPDATE identity.users SET display_name='renamed' WHERE id=$1", [agent])
  const renamed = (await entries('agent_changed', [owner!, friend!, roommate!, stranger!])).map(e => e.user_id)
  await since()
  await db.query('UPDATE identity.users SET removed_at=now() WHERE id=$1', [agent])
  const removed = await entries('agent_changed', [owner!, friend!, roommate!, stranger!, goneFriend!])
  const removedAt = (await db.query('SELECT removed_at FROM identity.users WHERE id=$1', [agent])).rows[0].removed_at as Date
  // The rename reaches friend and roommate (its owner learns through its own owned-agent entry); the removal reaches them
  // and the owner, never a stranger, each once, carrying when.
  expect(renamed.sort()).toEqual(expect.arrayContaining([friend, roommate]))
  expect(removed.map(e => e.user_id).sort()).toEqual([owner, friend, roommate].sort())
  expect(removed.map(e => e.user_id)).not.toContain(stranger)
  expect(removed.map(e => e.user_id), 'no entry for someone already removed').not.toContain(goneFriend)
  for (const e of removed) {
    expect(e.resource_key.agent_user_id).toBe(agent)
    expect(new Date(e.resource_key.removed_at as string).getTime()).toBe(removedAt.getTime())
  }
})

it('an alias edit carries change and the new value on the event it always used; removing it carries null', async () => {
  const [me, friend] = await humans(2)
  const g = randomUUID()
  await db.query("INSERT INTO chat.chats(id,kind,name,creator_user_id) VALUES ($1,'group','log values',$2)", [g, me])
  await db.query("INSERT INTO chat.chat_members(chat_id,user_id,role) VALUES ($1,$2,'owner')", [g, me])
  await since()
  await db.query("INSERT INTO identity.contact_overrides(owner_user_id,contact_user_id,alias,created_at,updated_at,target_kind) VALUES ($1,$2,'Pal',now(),now(),'contact')", [me, friend])
  expect((await entries('friendship_changed', [me!, friend!])).map(e => [e.user_id, e.resource_key]))
    .toEqual([[me, { contact_user_id: friend, change: 'alias', alias: 'Pal' }]])
  await since()
  await db.query("UPDATE identity.contact_overrides SET alias='Buddy' WHERE owner_user_id=$1 AND target_kind='contact' AND target_id=$2", [me, friend])
  expect((await entries('friendship_changed', [me!, friend!])).map(e => e.resource_key)).toEqual([{ contact_user_id: friend, change: 'alias', alias: 'Buddy' }])
  await since()
  await db.query("DELETE FROM identity.contact_overrides WHERE owner_user_id=$1 AND target_kind='contact' AND target_id=$2", [me, friend])
  expect((await entries('friendship_changed', [me!, friend!])).map(e => e.resource_key)).toEqual([{ contact_user_id: friend, change: 'alias', alias: null }])
  await since()
  await db.query("INSERT INTO identity.contact_overrides(owner_user_id,group_chat_id,alias,created_at,updated_at,target_kind) VALUES ($1,$2,'Team',now(),now(),'group')", [me, g])
  expect((await entries('chat_meta_changed', [me!, friend!])).map(e => [e.user_id, e.resource_key]))
    .toEqual([[me, { chat_id: g, change: 'alias', alias: 'Team' }]])
})

it('a contact group change writes one entry per group and statement to its owner, carrying the group as left', async () => {
  const [me, other, a, b, c] = await humans(5)
  const g = randomUUID(), mine = (key: Record<string, unknown>) => key
  const log = async () => (await entries('friendship_changed', [me!, other!, a!, b!, c!])).map(e => [e.user_id, mine(e.resource_key)])
  const value = (name: string, sortOrder: number, members: string[]) =>
    ({ change: 'contact_group', group_id: g, group: { id: g, name, sort_order: sortOrder, member_ids: members } })
  await since()
  await db.query("INSERT INTO identity.contact_groups(id,owner_user_id,name) VALUES ($1,$2,'Work')", [g, me])
  expect(await log()).toEqual([[me, value('Work', 0, [])]])
  // Three contacts in one statement: one entry, in the order added; the contacts themselves get nothing.
  await since()
  await db.query("INSERT INTO identity.contact_group_members(group_id,contact_user_id,created_at) VALUES ($1,$2,now()),($1,$3,now()+interval '1 s'),($1,$4,now()+interval '2 s')", [g, a, b, c])
  expect(await log()).toEqual([[me, value('Work', 0, [a!, b!, c!])]])
  await since()
  await db.query("UPDATE identity.contact_groups SET name='Team', sort_order=2 WHERE id=$1", [g])
  expect(await log()).toEqual([[me, value('Team', 2, [a!, b!, c!])]])
  // A touch that changes neither name nor order writes nothing.
  await since()
  await db.query('UPDATE identity.contact_groups SET updated_at=now() WHERE id=$1', [g])
  expect(await log()).toEqual([])
  await since()
  await db.query('DELETE FROM identity.contact_group_members WHERE group_id=$1 AND contact_user_id=$2', [g, b])
  expect(await log()).toEqual([[me, value('Team', 2, [a!, c!])]])
  // Deleting the group: one entry, the group null and a tombstone; its members' cascade adds none.
  await since()
  await db.query('DELETE FROM identity.contact_groups WHERE id=$1', [g])
  await db.query(FLUSH_REVISIONS)
  const gone = (await db.query('SELECT user_id,resource_key,tombstone FROM chat.account_revisions WHERE event=$1 AND user_id=ANY($2)',
    ['friendship_changed', [me, other, a, b, c]])).rows
  expect(gone).toEqual([{ user_id: me, resource_key: { change: 'contact_group', group_id: g, group: null }, tombstone: true }])
})
