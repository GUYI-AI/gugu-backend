import { randomUUID } from 'node:crypto'
import pg from 'pg'
import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from 'vitest'

const db = new pg.Client({ connectionString: process.env.GUGU_INTEGRATION_DATABASE_URL })
const sql = (s: string, args: unknown[] = []) => db.query(s, args)
let a: string, b: string, c: string, room: string
const as = (user = a) => sql("SELECT set_config('request.jwt.claims',$1,true)", [JSON.stringify({ sub: user, role: 'authenticated' })])
const policy = (limits: Record<string, number>, extra = {}) => sql("SELECT set_config('fixture.policy',$1,true)",
  [JSON.stringify({ deployment: 'test', limits, ...extra })])
const meter = async (key: string, group: string | null = null, scope = 'all') =>
  (await sql("SELECT item FROM jsonb_array_elements(chat.resource_usage($1,true,$2)->'items') item WHERE item->>'key'=$3",
    [group, scope, key])).rows[0]?.item
/** A limit refusal is told by its code (`hint`); the sentence stays what installed clients read. */
async function denied(s: string, args: unknown[], message: RegExp, hint?: string) {
  await sql('SAVEPOINT denied')
  try { await expect(sql(s, args)).rejects.toMatchObject({ message: expect.stringMatching(message), ...(hint && { hint }) }) }
  finally { await sql('ROLLBACK TO SAVEPOINT denied') }
}
const createAgent = "INSERT INTO identity.users(id,type,display_name,owner_user_id) VALUES ($1,'agent',$1,$2)"
const createRoom = "INSERT INTO chat.chats(id,kind,name,creator_user_id) VALUES ($1,'group','Room',$2)"
const seat = "INSERT INTO chat.chat_members(chat_id,user_id,role) VALUES ($1,$2,'member')"
const reserve = "SELECT chat.file_transfer_reserve($1,$2,$3,NULL,$4,$5)"
beforeAll(async () => {
  const url = new URL(process.env.GUGU_INTEGRATION_DATABASE_URL ?? '')
  if (!['postgres:', 'postgresql:'].includes(url.protocol) || !['localhost','127.0.0.1','[::1]'].includes(url.hostname)) {
    throw new Error('Resource tests need a disposable loopback database')
  }
  await db.connect()
})
afterAll(async () => { await db.end() })
beforeEach(async () => {
  await sql('BEGIN')
  ;[a,b,c,room] = Array.from({ length: 4 }, () => randomUUID())
  await sql(`CREATE OR REPLACE FUNCTION hooks.resource_policy(p_account text) RETURNS jsonb
    LANGUAGE sql STABLE SET search_path='' AS $$SELECT current_setting('fixture.policy')::jsonb$$`)
  await policy({})
  for (const id of [a,b,c]) await sql(`INSERT INTO auth.users(id,aud,role,email,raw_app_meta_data,raw_user_meta_data,created_at,updated_at)
    VALUES ($1,'authenticated','authenticated',$2,'{"provider":"email"}','{}',now(),now())`, [id,id+'@resource.invalid'])
  await as()
  await sql(createRoom,[room,a])
  await sql("INSERT INTO chat.chat_members(chat_id,user_id,role) VALUES ($1,$2,'owner')",[room,a])
})
afterEach(async () => { await sql('ROLLBACK') })

it('counts additional pool storage only in shared storage and checks the same value on reservation',async()=>{
  await sql(`CREATE OR REPLACE FUNCTION hooks.additional_storage(p_pool text) RETURNS bigint LANGUAGE sql STABLE SET search_path=''
    AS $$SELECT 7::bigint$$`)
  await policy({storage_bytes:9}, {accounts:[a,b],shared:true,pool:room,managed_files:true})
  expect(await meter('storage_bytes',null,'shared')).toMatchObject({used:7,limit:9})
  expect((await sql("SELECT used FROM chat_private.file_meter(jsonb_build_object('accounts',ARRAY[$1::text]),'storage_bytes')",[a])).rows[0].used).toBe('0')
  await denied("SELECT chat_private.check_file_growth($1,'upload',3)",[a],/文件存储/)
  await sql("SELECT chat_private.check_file_growth($1,'upload',2)",[a])
})

it('counts a group for whoever owns it now, and a transfer over the limit goes through', async () => {
  await policy({ groups_per_user: 1, group_members: 4 })
  await sql(createRoom,[randomUUID(),b])
  await sql(seat,[room,b])
  await sql('SELECT chat.transfer_group_owner_as($1,$2,$3)',[room,b,a])
  await as(b)
  expect(await meter('groups_per_user')).toMatchObject({ used: 2, limit: 1 })
  await denied(createRoom,[randomUUID(),b],/我是群主的群/,'limit_groups_per_user')
  await as(c)
  await denied('SELECT chat.resource_usage($1)',[room],/无法查看/)
  // Over the limit, the groups already there go on working.
  await sql(seat,[room,c])
  await as(a)
  expect(await meter('groups_per_user')).toMatchObject({ used: 0 })
  await sql(createRoom,[randomUUID(),a])
  // A restored group is checked against whoever owns it then.
  await sql("UPDATE chat.chats SET status='archived' WHERE id=$1",[room])
  await denied("UPDATE chat.chats SET status='active' WHERE id=$1",[room],/我是群主的群已到上限（1\/1）/)
})
it('counts a digital employee’s groups as its owner’s and records no maker', async () => {
  await policy({ groups_per_user: 2 })
  const agent=randomUUID(), made=randomUUID()
  await sql(createAgent,[agent,a])
  await sql(createRoom,[made,agent])
  expect(await meter('groups_per_user')).toMatchObject({ used: 2, limit: 2 })
  await denied(createRoom,[randomUUID(),a],/我是群主的群已到上限（2\/2）/)
  expect((await sql('SELECT DISTINCT account_id FROM chat_private.group_origins WHERE chat_id=ANY($1)',[[room,made]])).rows)
    .toEqual([{ account_id: null }])
})
it('counts only active agents across a pool, rechecks restoration and de-duplicates warnings across members', async () => {
  const agent = randomUUID(), other = randomUUID()
  await policy({ agent_total: 1 }, { accounts:[a,b],pool:room,shared:true })
  await sql(createAgent,[agent,a])
  expect(await meter('agent_total',null,'personal')).toBeUndefined()
  expect(await meter('agent_total',null,'shared')).toMatchObject({ used:1,warning:true })
  await as(b)
  expect(await meter('agent_total')).toMatchObject({ used:1,warning:false })
  await denied(createAgent,[other,b],/团队数字员工已到上限（1\/1）/,'limit_agent_total')
  await sql('UPDATE identity.users SET session_archived_at=now() WHERE id=$1',[agent])
  expect(await meter('agent_total')).toMatchObject({ used:0 })
  await sql(createAgent,[other,b])
  await denied('UPDATE identity.users SET session_archived_at=NULL WHERE id=$1',[agent],/团队数字员工已到上限/)
  expect(await meter('agent_total')).toMatchObject({ used:1,warning:true })
})
it('filters reports without hiding action refusals or consuming another view’s notice', async () => {
  await policy({ agent_total: 1, devices: 7 }, { accounts:[a,b],pool:room,shared:true,report_keys:['storage_bytes','download_bytes'] })
  const read = async (scope: string, keys: string[] | null) => (await sql(
    'SELECT chat.resource_usage(NULL,true,$1,$2)->\'items\' AS rows', [scope,keys])).rows[0].rows
  await denied("SELECT chat.resource_usage(NULL,true,'shared',NULL)",[],/无法查看/)
  await denied("SELECT chat.resource_usage(NULL,true,'shared',ARRAY['storage_bytes','agent_total'])",[],/无法查看/)
  expect(await read('shared',['storage_bytes'])).toMatchObject([{ key:'storage_bytes' }])
  expect(await read('all',['agent_total'])).toEqual([])
  expect(await read('all',['devices','tunnels'])).toEqual([])
  await sql(createAgent,[randomUUID(),a])
  expect(await meter('agent_total')).toBeUndefined()
  expect(await read('all',['agent_total','groups_per_user'])).toMatchObject([{ key:'groups_per_user' }])
  expect(await read('all',['agent_total'])).toMatchObject([{ key:'agent_total',warning:true,used:1,limit:1 }])
  expect(await read('all',['agent_total'])).toMatchObject([{ key:'agent_total',warning:false,used:1,limit:1 }])
  expect(await meter('group_members',room)).toMatchObject({ used:1 })
})

it('reads and claims only the meters on the requesting surface', async () => {
  await policy({ groups_per_user: 1, agent_total: 1 })
  await sql(createAgent, [randomUUID(), a])
  const read = async (keys: string[]) => (await sql("SELECT chat.resource_usage(NULL,true,'all',$1)->'items' AS rows", [keys])).rows[0].rows
  expect(await read(['agent_total'])).toMatchObject([{ key: 'agent_total', warning: true }])
  expect(await read(['groups_per_user'])).toMatchObject([{ key: 'groups_per_user', warning: true }])
  expect(await read(['agent_total'])).toMatchObject([{ key: 'agent_total', warning: false }])
  expect(await read([])).toEqual([])
  expect(await read(['tunnels', 'storage_bytes'])).toMatchObject([{ key: 'tunnels' }, { key: 'storage_bytes' }])
})

it('explains how to keep using existing friends and devices after a downgrade', async () => {
  const { rows } = await sql("SELECT chat_private.resource_message('{}','friends',7,4) AS friends, chat_private.resource_message('{}','devices',6,4) AS devices")
  expect(rows[0]).toEqual({
    friends: '好友 7 个，上限 4 个。已有的照常联系。先删除不常联系的再添加。',
    devices: '接入设备 6 台，上限 4 台。已接的照常用，暂时不能再加。移除不用的设备。',
  })
})

it('preserves established contacts and returns the same over-limit notice to a reader and a new invite', async () => {
  const [sender, recipient] = [a,c].sort()
  await as(sender)
  await sql('INSERT INTO identity.friendships(user_a_id,user_b_id) VALUES (least($1::text,$2::text),greatest($1::text,$2::text))',[sender,b])
  await policy({ friends: 0 })
  const message = '好友 1 个，上限 0 个。已有的照常联系。先删除不常联系的再添加。'
  expect(await meter('friends')).toMatchObject({ used: 1, limit: 0, message })
  await denied('INSERT INTO identity.friend_requests(sender_id,receiver_id) VALUES ($1,$2)',[sender,recipient],new RegExp(message))
  expect(await meter('friends')).toMatchObject({ used: 1, message })
})

it('enforces both endpoints when asking and accepting, including reversed requests', async () => {
  const add = 'INSERT INTO identity.friendships(user_a_id,user_b_id) VALUES (least($1::text,$2::text),greatest($1::text,$2::text))'
  const request = 'INSERT INTO identity.friend_requests(sender_id,receiver_id) VALUES ($1,$2)'
  await policy({ friends:1 })
  await sql(request,[c,a])
  await sql(add,[a,b])
  await denied(add,[c,a],/好友已到上限（1\/1）/,'limit_friends')
  await denied(request,[a,c],/好友已到上限（1\/1）/)
  expect(await meter('friends')).toMatchObject({ used:1 })
  // Someone with room who asks a full account is told the list is the other person's, not theirs.
  await as(c)
  await denied(request,[c,a],/^对方好友已到上限，暂时无法添加。$/,'limit_peer_friends')
  await denied(add,[c,a],/^对方好友已到上限，暂时无法添加。$/,'limit_peer_friends')
  // Both full: the caller hears about their own list, the one they can clear.
  await policy({ friends:0 })
  await denied(request,[c,a],/好友已到上限（0\/0）/)
  await policy({ friends:1 })
  await as(a)
  await sql('DELETE FROM identity.friendships WHERE $1 IN (user_a_id,user_b_id)',[a])
  await sql(add,[c,a])
})
it('distinguishes the effective local cap from the plan and explains who can raise it', async () => {
  await policy({ group_members: 4 }, { upgrade: { team_group_members: 9 } })
  await sql(seat, [room,b])
  await sql('UPDATE chat.chats SET max_members=2 WHERE id=$1', [room])
  const read = async () => (await sql("SELECT chat.resource_usage($1,false,'all',ARRAY['group_members']) AS data", [room])).rows[0].data
  expect(await read()).toMatchObject({ can_manage: true, group_limits: { group_members: 4 },
    items: [{ used: 2, limit: 2, message: '群已满（2/2）。移除成员，或调高成员上限。' }] })
  await as(b)
  expect(await read()).toMatchObject({ can_manage: false, upgrade: null,
    items: [{ message: '群已满（2/2）。请联系群管理员。' }] })
})
it('says a full group with its code at every entry that answers it, and leaves other refusals as they were', async () => {
  const agent=randomUUID(), seated=randomUUID()
  await sql(createAgent,[agent,a]); await sql(createAgent,[seated,a])
  await sql(seat,[room,seated])
  await policy({ group_members: 2 })
  const full = /^群已满（2\/2）。移除成员后再添加。$/
  await denied('SELECT chat.add_group_agent($1,$2,NULL,$3)',[room,agent,a],full,'limit_group_members')
  await denied("SELECT chat.request_group_invitation_as_v2($1,$2,'join us',$3)",[room,b,a],full,'limit_group_members')
  const request = (await sql(`INSERT INTO chat.group_join_requests(chat_id,requester_user_id,status)
    VALUES ($1,$2,'pending') RETURNING id`,[room,b])).rows[0].id
  await denied('SELECT chat.decide_group_join($1,true,$2)',[request,a],full,'limit_group_members')
  await policy({ group_members: 1 })
  await denied('SELECT chat.create_gugu_group($1,$2,$3,$4)',[randomUUID(),'Full',a,JSON.stringify([{ user_id: agent }])],
    /^群已满（1\/1）。移除成员后再添加。$/,'limit_group_members')
  await sql('UPDATE identity.users SET session_archived_at=now() WHERE id=$1',[agent])
  await denied('SELECT chat.create_gugu_group($1,$2,$3,$4)',[randomUUID(),'Archived',a,JSON.stringify([{ user_id: agent }])],
    /^cannot add .+ to group .+: agent_archived$/)
})
it('counts people and agents against one room cap and admits an equal human replacement above a reduced cap', async () => {
  const agent=randomUUID(), other=randomUUID()
  // The retired per-room agent cap is ignored where a policy still names it.
  await policy({group_members:2,group_agents:1}, { actions: { group_members: '更高版本不限。' } })
  await sql(createAgent,[agent,a]); await sql(createAgent,[other,a])
  await sql(seat,[room,agent])
  await denied(seat,[room,other],/^群已满（2\/2）。移除成员后再添加。更高版本不限。$/,'limit_group_members')
  await sql('UPDATE identity.users SET session_archived_at=now() WHERE id=$1',[agent])
  await sql(seat,[room,other])
  await denied('UPDATE identity.users SET session_archived_at=NULL WHERE id=$1',[agent],/群已满（2\/2）/)
  await policy({group_members:4,group_agents:1})
  await sql(seat,[room,b])
  await denied('UPDATE chat.chats SET max_members=6 WHERE id=$1',[room],/上限 4/,'limit_group_max_members')
  await policy({group_members:2})
  await denied(seat,[room,c],/群里有 3 人，上限 2 人。已在群里的不受影响，暂时不能再加。/)
  await sql('SELECT chat_private.reserve_group_replacement($1,$2,$3)',[room,b,c])
  await sql('DELETE FROM chat.chat_members WHERE chat_id=$1 AND user_id=$2',[room,b])
  await sql(seat,[room,c])
  expect(await meter('group_members',room)).toMatchObject({used:3,limit:2})
})
it('keeps a room’s own cap under a plan with none, and still gives a retained member its seat back', async () => {
  const agent=randomUUID()
  await sql('UPDATE chat.chats SET max_members=2 WHERE id=$1',[room])
  await sql(createAgent,[agent,a])
  await sql(seat,[room,agent])
  await sql('UPDATE identity.users SET session_archived_at=now() WHERE id=$1',[agent])
  await sql(seat,[room,b])
  await denied(seat,[room,c],/群已满（2\/2）/)
  await sql('UPDATE identity.users SET session_archived_at=NULL WHERE id=$1',[agent])
})
it('asks the owner’s plan for a room that a digital employee made', async () => {
  const agent=randomUUID(), older=randomUUID()
  await sql(createAgent,[agent,a])
  await sql(createRoom,[older,agent])
  await sql(`CREATE OR REPLACE FUNCTION hooks.resource_policy(p_account text) RETURNS jsonb LANGUAGE sql STABLE SET search_path=''
    AS $$SELECT jsonb_build_object('deployment','test','limits',
      CASE WHEN p_account='${a}' THEN '{}'::jsonb ELSE '{"group_members":1}'::jsonb END)$$`)
  await sql(seat,[older,b])
  await sql(seat,[older,c])
  await sql('UPDATE chat.chats SET max_members=500 WHERE id=$1',[older])
})
it('measures a handed-over group by the plan of its owner now', async () => {
  await sql(`CREATE OR REPLACE FUNCTION hooks.resource_policy(p_account text) RETURNS jsonb LANGUAGE sql STABLE SET search_path=''
    AS $$SELECT jsonb_build_object('deployment','test','limits',
      CASE WHEN p_account='${a}' THEN '{"group_members":2}' ELSE '{}' END::jsonb)$$`)
  await sql(seat,[room,b])
  await denied(seat,[room,c],/群已满（2\/2）/)
  await sql('SELECT chat.transfer_group_owner_as($1,$2,$3)',[room,b,a])
  await sql(seat,[room,c])
  await as(b)
  await sql('SELECT chat.transfer_group_owner_as($1,$2,$3)',[room,a,b])
  await denied('UPDATE chat.chats SET max_members=4 WHERE id=$1',[room],/上限 2/)
})
it('deduplicates physical machines across accounts and discloses no other member endpoints', async () => {
  await policy({devices:2,tunnels:1},{accounts:[a,b],pool:room,shared:true})
  const insert = `INSERT INTO identity.gugu_devices(device_id,user_id,machine_id,label,hostname,platform,status,last_seen_at,capabilities,tier)
      VALUES ($1,$2,$3,'Fixture','example','linux','online',now(),'{"host_kind":"server"}',$1)`
  await sql(insert,[randomUUID(),b,'other'])
  const refusal = (await sql("SELECT identity.gugu_machine_limit_refusal($1,'new','tunnel') AS r",[a])).rows[0].r
  expect(refusal).toMatchObject({limit:'tunnel',used:1,max:1,machines:[]})
  await sql(insert,[randomUUID(),a,'other'])
  expect(await meter('devices')).toMatchObject({used:1})
  expect(await meter('tunnels')).toMatchObject({used:1})
})
it('keeps upload headroom atomic and accounts for late, repeated and over-limit download observations', async () => {
  await policy({file_bytes:17,storage_bytes:19,download_bytes:7},
    {managed_files:true,shared:true,accounts:[a,b],pool:room,observe:['download_bytes']})
  await sql(`INSERT INTO chat.file_transfer_limits(scope,scope_id,settings) VALUES ('global','*',$1)
    ON CONFLICT (scope,scope_id) DO UPDATE SET settings=excluded.settings`,[{
      inventory_ready:true,storage_global_bytes:9007199254740991,download_global_bytes:9007199254740991,
      file_max_bytes:1000,upload_permit_seconds:300,upload_edge_seconds:400,upload_sign_seconds:900,
      upload_inflight_seconds:600,sign_window_seconds:60,sign_account_count:1000,sign_group_count:1000,
    }])
  await denied(reserve,[randomUUID(),'upload',a,18,'large'],/文件 18 B，单个文件最大 17 B/,'file_transfer_too_large')
  const id=randomUUID()
  for (let i=0;i<2;i++) await sql(reserve,[id,'upload',a,17,'held'])
  await denied(reserve,[randomUUID(),'upload',b,3,'second'],/文件存储已用 17 B，上限 19 B/,'file_transfer_account_storage_full')
  expect(await meter('storage_bytes')).toMatchObject({used:0,reserved:17,warning:true})
  const download=randomUUID()
  await sql(reserve,[download,'download',b,11,'download'])
  expect(await meter('download_bytes')).toMatchObject({reserved:11,used:0,observe_only:true})
  for (let i=0;i<2;i++) await sql('SELECT chat.file_transfer_observe($1,$2,13,now())',[download,download])
  expect(await meter('download_bytes')).toMatchObject({used:13,reserved:0,overage:6})
  await sql(reserve,[randomUUID(),'download',a,1,'more'])
})
