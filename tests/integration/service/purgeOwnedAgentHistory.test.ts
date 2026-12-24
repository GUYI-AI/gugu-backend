import { randomUUID } from 'node:crypto'
import { Client } from 'pg'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'

// Permanent delete of an archived session: the owner erases what belonged only to the removed
// agent and them; group history stays with the identity row as its tombstone.
let db: Client
let owner: string, peer: string, stranger: string, agent: string, older: string, device: string
let dm: string, olderDm: string, group: string, peerDm: string
const ownedObjects: string[] = []
async function admin() { await db.query('RESET ROLE') }
async function as(id: string) {
  await db.query('SET LOCAL ROLE authenticated')
  await db.query("SELECT set_config('request.jwt.claims',$1,true)", [JSON.stringify({ sub: id, role: 'authenticated' })])
}
async function row(sql: string, args: unknown[] = []) { return (await db.query(sql, args)).rows[0] }
async function count(sql: string, args: unknown[] = []) { return (await row(`SELECT count(*)::int n FROM ${sql}`, args)).n as number }
async function archive(id: string) {
  await as(owner); await db.query('SELECT identity.archive_user($1,true)', [id]); await admin()
}
async function purge(ids: string[], caller = owner) {
  await as(caller)
  const result = (await row('SELECT identity.purge_owned_agent_history($1::text[]) r', [ids])).r
  await admin(); return result
}
async function refused(ids: string[] | null, caller: string | null = owner) {
  await db.query('SAVEPOINT refusal')
  try {
    if (caller) await as(caller); else await db.query('SET LOCAL ROLE authenticated')
    await db.query('SELECT identity.purge_owned_agent_history($1::text[])', [ids])
  } catch (error) {
    await db.query('ROLLBACK TO SAVEPOINT refusal'); await admin()
    return error as Error & { code: string }
  }
  throw new Error('Expected refusal')
}
async function chat(id: string, kind: 'dm' | 'group', members: string[]) {
  await db.query("INSERT INTO chat.chats(id,kind,name,creator_user_id) VALUES($1,$2,'Purge fixture',$3)", [id, kind, owner])
  for (const [index, member] of members.entries()) {
    await db.query('INSERT INTO chat.chat_members(chat_id,user_id,role) VALUES($1,$2,$3)', [id, member, index === 0 ? 'owner' : 'member'])
  }
}
async function say(chatId: string, sender: string) {
  const id = randomUUID()
  // An agent's unaddressed message says '{}' (20261220120000); a person's stays NULL.
  await db.query(`INSERT INTO chat.messages(id,chat_id,sender_user_id,content,to_user_ids) VALUES($1,$2,$3,'Purge fixture',
    CASE WHEN EXISTS (SELECT 1 FROM identity.users u WHERE u.id = $3 AND u.type = 'agent') THEN '{}'::text[] END)`, [id, chatId, sender])
  return id
}
async function binary(chatId: string, creator: string) {
  const pointer = chatId + '/' + creator + '/' + randomUUID() + '.bin'
  await db.query("INSERT INTO storage.objects(bucket_id,name) VALUES('workspace',$1)", [pointer]); ownedObjects.push(pointer)
  return row(`INSERT INTO chat.workspace_items(chat_id,kind,filename,content_type,size_bytes,blob_id,created_by)
    VALUES($1,'file',$4,'application/octet-stream',8,chat.file_blob_for_object('workspace',$2),$3)
    RETURNING id,blob_id`, [chatId, pointer, creator, randomUUID() + '.bin'])
}
beforeAll(async () => {
  const url = new URL(process.env.GUGU_INTEGRATION_DATABASE_URL ?? '')
  if (!['postgres:', 'postgresql:'].includes(url.protocol) || !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)) {
    throw new Error('Purge contracts require the disposable loopback database')
  }
  db = new Client({ connectionString: url.href }); await db.connect()
})
afterAll(async () => { await db?.end() })
beforeEach(async () => {
  await db.query('BEGIN')
  ;[owner, peer, stranger, agent, older, device, dm, olderDm, group, peerDm] = Array.from({ length: 10 }, randomUUID)
  for (const id of [owner, peer, stranger]) await db.query(`INSERT INTO auth.users(id,aud,role,email,created_at,updated_at)
    VALUES($1,'authenticated','authenticated',$2,now(),now())`, [id, `${id}@purge.invalid`])
  await db.query(`INSERT INTO identity.gugu_devices(device_id,user_id,label,hostname,platform)
    VALUES($1,$2,'purge fixture','fixture','linux')`, [device, owner])
  // One session, two historical identities (archive with removal → restore → archive again).
  for (const id of [agent, older]) await db.query(`INSERT INTO identity.users(id,type,display_name,owner_user_id,device_id,agent_public)
    VALUES($1,'agent','Purge fixture',$2,$3,true)`, [id, owner, device])
  await chat(dm, 'dm', [owner, agent])
  await chat(olderDm, 'dm', [owner, older])
  await chat(group, 'group', [owner, agent, peer])
  await chat(peerDm, 'dm', [peer, agent])
  for (const id of [agent, older]) {
    await db.query(`INSERT INTO identity.agent_scheduled_tasks(agent_user_id,owner_user_id,chat_id,prompt,interval_seconds)
      VALUES($1,$2,$3,'fixture',60)`, [id, owner, id === agent ? dm : olderDm])
    await db.query('INSERT INTO identity.agent_sessions(agent_user_id,provider_session_id,device_id) VALUES($1,$2,$3)', [id, randomUUID(), device])
    await db.query("INSERT INTO identity.agent_runtime_states(agent_user_id,owner_user_id,runtime_status,last_seen_at) VALUES($1,$2,'offline',now())", [id, owner])
    await db.query('INSERT INTO identity.agent_session_archive_intervals(agent_user_id,id,archived_at) VALUES($1,$2,now())', [id, randomUUID()])
  }
})
afterEach(async () => {
  if (!db) return
  await db.query('ROLLBACK') // also ends SET LOCAL ROLE, even after a failed statement
  ownedObjects.length = 0
})

describe('purge_owned_agent_history', () => {
  it('refuses until every identity is the caller\'s removed agent, and touches nothing on refusal', async () => {
    await say(dm, agent)
    expect((await refused([agent], null)).code).toBe('42501')
    expect((await refused([agent])).code).toBe('55000') // live identity: archive with removal first
    await archive(agent)
    expect((await refused([agent], peer)).code).toBe('42501')
    expect((await refused([agent, peer])).code).toBe('42501') // a human is not an owned agent
    expect((await refused([agent, older])).code).toBe('55000') // one of them is still live
    expect((await refused([])).code).toBe('22023')
    expect((await refused(null)).code).toBe('22023')
    expect((await refused(Array.from({ length: 51 }, randomUUID))).code).toBe('22023') // one batch is at most 50
    expect(await count('chat.chats WHERE id=$1', [dm])).toBe(1)
    expect(await count('identity.agent_sessions WHERE agent_user_id=$1', [agent])).toBe(1)
  })

  it('erases the owner↔agent conversations and agent state for every historical identity; group history and tombstones stay', async () => {
    const dmMessage = await say(dm, agent)
    await say(olderDm, owner)
    const groupMessage = await say(group, agent)
    await say(peerDm, agent)
    const file = await binary(dm, agent)
    const groupFile = await binary(group, agent)
    await archive(agent); await archive(older)

    const receipt = await purge([older, agent, agent])
    expect(receipt).toEqual({ purged: [agent, older].sort(), conversations: 2 })

    expect(await count('chat.chats WHERE id=ANY($1)', [[dm, olderDm]])).toBe(0)
    expect(await count('chat.messages WHERE id=$1', [dmMessage])).toBe(0)
    expect(await count('chat.workspace_items WHERE id=$1', [file.id])).toBe(0)
    expect(await count('chat.file_blob_gc WHERE blob_id=$1', [file.blob_id])).toBe(1)
    for (const table of ['identity.agent_scheduled_tasks', 'identity.agent_sessions', 'identity.agent_runtime_states', 'identity.agent_session_archive_intervals']) {
      expect(await count(`${table} WHERE agent_user_id=ANY($1)`, [[agent, older]]), table).toBe(0)
    }

    // Kept: the group, the agent's message and file there, a DM with someone else.
    expect(await count('chat.messages WHERE id=$1 AND sender_user_id=$2', [groupMessage, agent])).toBe(1)
    expect(await count('chat.workspace_items WHERE id=$1', [groupFile.id])).toBe(1)
    expect(await count('chat.chats WHERE id=$1', [peerDm])).toBe(1)
    // The identity rows are the tombstones: still removed, still not restorable.
    expect(await count('identity.users WHERE id=ANY($1) AND removed_at IS NOT NULL', [[agent, older]])).toBe(2)
  })

  it('is idempotent: a retry returns the same identities and changes nothing else', async () => {
    await say(dm, agent); await say(group, agent)
    await archive(agent)
    expect((await purge([agent])).purged).toEqual([agent])
    const groupRows = await count('chat.messages WHERE chat_id=$1', [group])
    expect(await purge([agent])).toEqual({ purged: [agent], conversations: 0 })
    expect(await count('chat.messages WHERE chat_id=$1', [group])).toBe(groupRows)
  })

  it('leaves another owner\'s data alone', async () => {
    await archive(agent)
    await db.query(`INSERT INTO identity.agent_scheduled_tasks(agent_user_id,owner_user_id,chat_id,prompt,interval_seconds)
      VALUES($1,$2,$3,'foreign row',60)`, [agent, stranger, group])
    await purge([agent])
    expect(await count('identity.agent_scheduled_tasks WHERE owner_user_id=$1', [stranger])).toBe(1)
  })
})
