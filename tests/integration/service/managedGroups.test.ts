import { randomUUID } from 'node:crypto'
import { Client } from 'pg'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'

let db: Client
let owner: string, colleague: string, recipient: string, outsider: string, agent: string, account: string, room: string
let replacementAvailable: boolean

beforeAll(async () => {
  const url = new URL(process.env.GUGU_INTEGRATION_DATABASE_URL ?? '')
  if (!['postgres:', 'postgresql:'].includes(url.protocol) || !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)
    || url.searchParams.getAll('host').some(host => !host.startsWith('/'))) {
    throw new Error('managedGroups requires a disposable loopback database')
  }
  db = new Client({ connectionString: url.href })
  await db.connect()
  replacementAvailable = (await db.query(`SELECT to_regprocedure('chat_private.reserve_group_replacement(text,text,text)') IS NOT NULL AS present`)).rows[0].present
})
afterAll(async () => { await db?.end() })

beforeEach(async () => {
  await db.query('BEGIN')
  ;[owner, colleague, recipient, outsider, room] = Array.from({ length: 5 }, () => randomUUID())
  for (const uid of [owner, colleague, recipient, outsider]) {
    await db.query(`INSERT INTO auth.users(id,aud,role,email,raw_app_meta_data,raw_user_meta_data,created_at,updated_at)
      VALUES ($1,'authenticated','authenticated',$2,'{}','{}',now(),now())`, [uid, uid + '@managed-groups.invalid'])
  }
  account = (await db.query(`SELECT account_id FROM managed_runtime.new_host($1,$2,'Group host','local')`,
    [randomUUID(), randomUUID()])).rows[0].account_id
  agent = (await db.query(`SELECT managed_runtime.new_agent($1,'Group worker') AS id`, [account])).rows[0].id
  await db.query(`INSERT INTO chat.chats(id,kind,name,creator_user_id) VALUES ($1,'group','Managed group',$2)`, [room, owner])
  await db.query(`INSERT INTO chat.chat_members(chat_id,user_id,role) VALUES ($1,$2,'owner'),($1,$3,'member')`, [room, owner, colleague])
})
afterEach(async () => {
  try { await db.query('RESET ROLE'); await db.query('SET CONSTRAINTS ALL IMMEDIATE') }
  finally { await db.query('ROLLBACK') }
})

async function rejects(run: () => Promise<unknown>, reason: string) {
  await db.query('SAVEPOINT denied')
  try { await expect(run()).rejects.toThrow(reason) }
  finally { await db.query('ROLLBACK TO SAVEPOINT denied') }
}
async function policy() {
  // The test installation recognizes three human callers. No real membership or service is used.
  await db.query(`CREATE OR REPLACE FUNCTION managed_runtime.group_allows(p_scope uuid,p_chat text,p_agent text,p_actor text,p_action text)
    RETURNS boolean LANGUAGE sql STABLE SET search_path='' AS $$
      SELECT p_actor IN ('${owner}','${colleague}','${recipient}')
        AND p_chat='${room}' AND p_agent='${agent}' AND p_action IN ('admit','join','invoke','remove')
    $$;
    CREATE OR REPLACE FUNCTION managed_runtime.authorized(p_scope uuid,p_agent text,p_actor uuid,p_chat text)
    RETURNS boolean LANGUAGE sql STABLE SET search_path='' AS $$ SELECT true $$`)
}
const manage = (actor = owner, add = true) =>
  db.query('SELECT managed_runtime.set_group_agent($1,$2,$3,$4)', [room, agent, actor, add])
const depart = (from: string, to: string | null, confirmed = false) =>
  db.query('SELECT managed_runtime.handover_group($1,$2,$3,$4) AS receipt', [room, from, to, confirmed])
const members = async (id = room) => Object.fromEntries((await db.query(
  'SELECT user_id,role FROM chat.chat_members WHERE chat_id=$1', [id])).rows.map(x => [x.user_id, x.role]))

async function send(actor: string, chat = room, whisper = false) {
  const id = randomUUID()
  await db.query('SET LOCAL ROLE authenticated')
  await db.query("SELECT set_config('request.jwt.claims',$1,true)", [JSON.stringify({ sub: actor, role: 'authenticated' })])
  await db.query(`INSERT INTO chat.messages(id,chat_id,sender_user_id,content,to_user_ids,is_whisper)
    VALUES($1,$2,$3,'Can you help?',ARRAY[$4::text],$5)`, [id, chat, actor, agent, whisper])
  await db.query('RESET ROLE')
  await db.query("SELECT set_config('request.jwt.claims','',true)")
  return id
}

describe('Internal group handover', () => {
  it('requires service-internal access, an active human successor and explicit history consent', async () => {
    for (const role of ['anon', 'authenticated', 'service_role']) {
      await rejects(async () => {
        await db.query('SET LOCAL ROLE ' + role)
        await depart(owner, colleague)
      }, 'permission denied')
    }
    for (const id of [owner, account, agent]) await rejects(() => depart(owner, id, true), 'managed_invalid_successor')
    await rejects(() => depart(owner, recipient), 'managed_history_confirmation_required')
    await db.query(`UPDATE auth.users SET banned_until=now()+interval '1 day' WHERE id=$1`, [recipient])
    await rejects(() => depart(owner, recipient, true), 'managed_invalid_successor')
    expect(await members()).toEqual({ [owner]: 'owner', [colleague]: 'member' })
  })

  it('moves an existing seat, preserves messages and removes the old owner from topics', async () => {
    const anchor = randomUUID(), topic = randomUUID()
    await db.query(`INSERT INTO chat.messages(id,chat_id,sender_user_id,content) VALUES($1,$2,$3,'Keep me')`, [anchor, room, owner])
    await db.query(`INSERT INTO chat.chats(id,kind,name,creator_user_id,source_chat_id,source_message_id)
      VALUES($1,'topic','Topic',$2,$3,$4)`, [topic, owner, room, anchor])
    await db.query('INSERT INTO chat.chat_members(chat_id,user_id) VALUES ($1,$2)', [topic, owner])
    await db.query(`UPDATE auth.users SET banned_until=now()+interval '1 day' WHERE id=$1`, [owner])
    expect((await depart(owner, colleague)).rows[0].receipt).toMatchObject({ joined: false, recipient_role: 'member', owner_user_id: colleague })
    expect(await members()).toEqual({ [colleague]: 'owner' })
    expect(await members(topic)).toEqual({})
    expect((await db.query('SELECT sender_user_id,content FROM chat.messages WHERE id=$1', [anchor])).rows[0])
      .toEqual({ sender_user_id: owner, content: 'Keep me' })
    await rejects(() => depart(owner, colleague), 'managed_member_required')
  })

  it.each([1, 2])('cannot inflate capacity or reuse the departing member at a limit of %i', async cap => {
    await db.query('UPDATE chat.chats SET max_members=$1 WHERE id=$2', [cap, room])
    if (!replacementAvailable) {
      await rejects(() => depart(owner, recipient, true), 'managed_group_replacement_unavailable')
      expect(await members()).toEqual({ [owner]: 'owner', [colleague]: 'member' })
      return
    }
    expect((await depart(owner, recipient, true)).rows[0].receipt.joined).toBe(true)
    expect(await members()).toEqual({ [recipient]: 'owner', [colleague]: 'member' })
    expect((await db.query('SELECT max_members,creator_user_id FROM chat.chats WHERE id=$1', [room])).rows[0])
      .toEqual({ max_members: cap, creator_user_id: recipient })
    await rejects(() => db.query('SELECT chat.insert_group_member($1,$2)', [room, outsider]), 'member_limit_reached')
  })

  it('removes an administrator without granting the successor a seat or changing the creator', async () => {
    await db.query("UPDATE chat.chat_members SET role='admin' WHERE chat_id=$1 AND user_id=$2", [room, colleague])
    await rejects(() => depart(colleague, recipient, true), 'managed_not_group_owner')
    await depart(colleague, null)
    expect(await members()).toEqual({ [owner]: 'owner' })
  })

  it('fails closed if the reservation capability is absent, leaving both original seats intact', async () => {
    if (replacementAvailable) await db.query(
      'ALTER FUNCTION chat_private.reserve_group_replacement(text,text,text) RENAME TO fixture_unavailable_reservation')
    await rejects(() => depart(owner, recipient, true), 'managed_group_replacement_unavailable')
    expect(await members()).toEqual({ [owner]: 'owner', [colleague]: 'member' })
  })
})

describe('Managed group admission and messages', () => {
  it('defaults closed, requires a manager and rejects a legacy membership insertion', async () => {
    await rejects(() => manage(), 'managed_group_forbidden')
    await rejects(() => db.query('SELECT chat.insert_group_member($1,$2)', [room, agent]), 'managed_admission_required')
    await policy()
    await rejects(() => manage(colleague), 'managed_group_forbidden')
    await manage()
    await manage()
    await rejects(() => db.query('SELECT chat.insert_group_member($1,$2)', [room, outsider]), 'managed_external_approval_required')
    await manage(owner, false)
    await db.query('SELECT chat.insert_group_member($1,$2)', [room, outsider])
    await rejects(() => manage(), 'managed_external_approval_required')
    expect(await members()).toEqual({ [owner]: 'owner', [colleague]: 'member', [outsider]: 'member' })
  })

  it('allows a named topic call and a single scoped reply without enrolling the host or sending a legacy command', async () => {
    await policy()
    await manage()
    const topic = randomUUID(), anchor = randomUUID()
    await db.query(`INSERT INTO chat.messages(id,chat_id,sender_user_id,content) VALUES($1,$2,$3,'Open topic')`, [anchor, room, colleague])
    await db.query(`INSERT INTO chat.chats(id,kind,name,creator_user_id,source_chat_id,source_message_id)
      VALUES($1,'topic','Topic',$2,$3,$4)`, [topic, colleague, room, anchor])
    const id = await send(colleague, topic)
    expect(await members(topic)).toEqual({ [colleague]: 'member', [agent]: 'member' })
    const jobs = await db.query('SELECT operation_id,actor_id,chat_id FROM managed_runtime.jobs WHERE message_id=$1', [id])
    expect(jobs.rows).toEqual([{ operation_id: expect.any(String), actor_id: colleague, chat_id: topic }])
    expect((await db.query('SELECT 1 FROM identity.gugu_device_commands WHERE user_id=$1', [account])).rows).toEqual([])
    const answer = (where = topic, content = 'Here') =>
      db.query('SELECT managed_runtime.reply($1,$2,$3,$4,$5)', [agent, where, id, content, jobs.rows[0].operation_id])
    await rejects(() => answer(), 'managed_reply_forbidden')
    await db.query('SELECT managed_runtime.claim($1)', [account])
    await rejects(() => answer(room), 'managed_reply_forbidden')
    await answer()
    await answer()
    await rejects(() => answer(topic, 'Changed'), 'managed_reply_conflict')
    expect((await db.query('SELECT chat_id,sender_user_id,content,to_user_ids FROM chat.messages WHERE reply_to_message_id=$1', [id])).rows)
      .toEqual([{ chat_id: topic, sender_user_id: agent, content: 'Here', to_user_ids: [colleague] }])
    await manage(owner, false)
    expect(await members(topic)).toEqual({ [colleague]: 'member' })
  })

  it('records the host account for a seat a signed-in manager adds, so that manager does not accompany it', async () => {
    await policy()
    await db.query(`UPDATE chat.chat_members SET role='admin' WHERE chat_id=$1 AND user_id=$2`, [room, colleague])
    await db.query("SELECT set_config('request.jwt.claims',$1,true)", [JSON.stringify({ sub: colleague })])
    await manage(colleague)
    expect((await db.query('SELECT admitted_by FROM chat.chat_members WHERE chat_id=$1 AND user_id=$2', [room, agent])).rows)
      .toEqual([{ admitted_by: account }])
    const topic = randomUUID(), anchor = randomUUID()
    await db.query(`INSERT INTO chat.messages(id,chat_id,sender_user_id,content) VALUES($1,$2,$3,'Open topic')`, [anchor, room, owner])
    await db.query(`INSERT INTO chat.chats(id,kind,name,creator_user_id,source_chat_id,source_message_id)
      VALUES($1,'topic','Topic',$2,$3,$4)`, [topic, owner, room, anchor])
    await send(owner, topic)
    expect(await members(topic)).toEqual({ [owner]: 'member', [agent]: 'member' })
    await db.query('DELETE FROM chat.chat_members WHERE chat_id=$1 AND user_id=$2', [room, colleague])
    expect(await members()).toEqual({ [owner]: 'owner', [agent]: 'member' })
  })

  it('filters external callers even after an external admission, and keeps a whisper private', async () => {
    await policy()
    await manage()
    await db.query(`CREATE OR REPLACE FUNCTION managed_runtime.group_allows(p_scope uuid,p_chat text,p_agent text,p_actor text,p_action text)
      RETURNS boolean LANGUAGE sql STABLE SET search_path='' AS $$
        SELECT p_action='admit' OR (p_action='invoke' AND p_actor='${colleague}')
      $$`)
    await db.query('SELECT chat.insert_group_member($1,$2)', [room, outsider])
    const denied = await send(outsider)
    expect((await db.query('SELECT 1 FROM chat.message_agent_wakes WHERE message_id=$1', [denied])).rows).toEqual([])
    expect((await db.query('SELECT 1 FROM managed_runtime.jobs WHERE message_id=$1', [denied])).rows).toEqual([])
    const allowed = await send(colleague, room, true)
    await db.query('SELECT managed_runtime.claim($1)', [account])
    await db.query("SELECT managed_runtime.reply(agent_id,chat_id,message_id,'Private answer',operation_id) FROM managed_runtime.jobs WHERE message_id=$1", [allowed])
    expect((await db.query('SELECT is_whisper,to_user_ids FROM chat.messages WHERE reply_to_message_id=$1', [allowed])).rows)
      .toEqual([{ is_whisper: true, to_user_ids: [colleague] }])
  })

  it('does not revive pending work when a departed person re-joins', async () => {
    await policy()
    await manage()
    const id = await send(colleague)
    await depart(colleague, null)
    await db.query('SELECT chat.insert_group_member($1,$2)', [room, colleague])
    await db.query('SELECT managed_runtime.claim($1)', [account])
    expect((await db.query('SELECT state FROM managed_runtime.jobs WHERE message_id=$1', [id])).rows).toEqual([{ state: 'cancelled' }])
  })

  it('checks both audiences and leaves an ordinary message intact when execution is disabled', async () => {
    await policy()
    await manage()
    const second = (await db.query(`SELECT account_id FROM managed_runtime.new_host($1,$2,'Second host','local')`,
      [randomUUID(), randomUUID()])).rows[0].account_id
    const another = (await db.query(`SELECT managed_runtime.new_agent($1,'Another worker') AS id`, [second])).rows[0].id
    await db.query(`CREATE OR REPLACE FUNCTION managed_runtime.group_allows(p_scope uuid,p_chat text,p_agent text,p_actor text,p_action text)
      RETURNS boolean LANGUAGE sql STABLE SET search_path='' AS $$
        SELECT p_action<>'admit' OR p_actor<>'${second}'
      $$;
      CREATE OR REPLACE FUNCTION managed_runtime.authorized(p_scope uuid,p_agent text,p_actor uuid,p_chat text)
      RETURNS boolean LANGUAGE sql STABLE SET search_path='' AS $$ SELECT false $$`)
    await rejects(() => db.query('SELECT managed_runtime.set_group_agent($1,$2,$3,true)', [room, another, owner]),
      'managed_external_approval_required')
    const id = await send(colleague)
    expect((await db.query('SELECT content FROM chat.messages WHERE id=$1', [id])).rows).toEqual([{ content: 'Can you help?' }])
    expect((await db.query('SELECT 1 FROM managed_runtime.jobs WHERE message_id=$1', [id])).rows).toEqual([])
    expect((await db.query('SELECT 1 FROM identity.gugu_device_commands WHERE user_id=$1', [account])).rows).toEqual([])
  })

  it('revokes a claimed reply after a pause and refuses private work without a direct grant', async () => {
    await policy()
    await manage()
    const dm = randomUUID()
    await db.query("INSERT INTO chat.chats(id,kind,creator_user_id) VALUES ($1,'dm',$2)", [dm, colleague])
    await db.query('INSERT INTO chat.chat_members(chat_id,user_id) VALUES ($1,$2),($1,$3)', [dm, colleague, agent])
    expect((await db.query('SELECT managed_runtime.can_invoke($1,$2,$3) AS allowed', [dm, agent, colleague])).rows)
      .toEqual([{ allowed: false }])
    const id = await send(colleague)
    await db.query('SELECT managed_runtime.claim($1)', [account])
    await db.query("UPDATE managed_runtime.agents SET state='paused',epoch=epoch+1 WHERE agent_id=$1", [agent])
    await rejects(() => db.query("SELECT managed_runtime.reply(agent_id,chat_id,message_id,'Too late',operation_id) FROM managed_runtime.jobs WHERE message_id=$1", [id]),
      'managed_reply_forbidden')
    expect((await db.query('SELECT 1 FROM chat.messages WHERE reply_to_message_id=$1', [id])).rows).toEqual([])
  })
})
