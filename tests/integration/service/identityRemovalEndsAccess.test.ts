import { randomUUID } from 'node:crypto'
import { Client } from 'pg'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { rewindLaterReleases } from '../../support/opsRollback'

// What a removed agent set up ends with it. An account ends by being deleted, not by archive_user.
const connectionString = process.env.GUGU_INTEGRATION_DATABASE_URL ?? ''
const replaced = [
  'identity.archive_user(text,boolean)',
  'chat.send_friend_message_as_owner(text,text,text,text)',
  'chat.send_friend_file_as_owner(text,text,text,text,text,text)',
  'identity.set_agent_model_selection(text,jsonb)',
  'identity.remove_device(text,boolean)',
]
let db: Client
let owner: string, friend: string, agent: string, other: string, device: string, group: string

async function admin(client = db) { await client.query('RESET ROLE') }
async function signedIn(client = db, account = owner) {
  await client.query("SELECT set_config('request.jwt.claims',$1,true)", [JSON.stringify({ sub: account, role: 'authenticated' })])
  await client.query('SET LOCAL ROLE authenticated')
}
async function asOwner(sql: string, args: unknown[] = []) {
  await signedIn()
  const result = await db.query(sql, args)
  await admin()
  return result.rows
}
async function refused(sql: string, args: unknown[] = []) {
  await db.query('SAVEPOINT refusal')
  try {
    await asOwner(sql, args)
  } catch (error) {
    await db.query('ROLLBACK TO SAVEPOINT refusal'); await admin()
    return error as Error & { code: string }
  }
  throw new Error('Expected a refusal')
}
const remove = (id = agent) => asOwner('SELECT identity.archive_user($1,true) AS receipt', [id])
async function post(token: string) {
  await db.query('SET LOCAL ROLE service_role')
  const { rows } = await db.query('SELECT chat.webhook_post($1,NULL,$2) AS r', [token, 'from the hook'])
  await admin()
  return rows[0].r as { ok: boolean, error?: string }
}
async function hook(maker: string, to: string[] = []) {
  const [row] = await asOwner('SELECT id,token FROM chat.group_webhook_create($1,$2,$3,$4)', [group, 'hook', to, maker])
  return row as { id: string, token: string }
}
const stored = async (id: string) => (await db.query('SELECT token,disabled_at FROM chat.group_webhooks WHERE id=$1', [id])).rows[0]

async function seed() {
  ;[owner, friend, agent, other, device, group] = Array.from({ length: 6 }, randomUUID)
  for (const id of [owner, friend]) await db.query(`INSERT INTO auth.users(id,aud,role,email,created_at,updated_at)
    VALUES($1,'authenticated','authenticated',$2,now(),now())`, [id, `${id}@removal.invalid`])
  await db.query(`INSERT INTO identity.gugu_devices(device_id,user_id,label,hostname,platform)
    VALUES($1,$2,'removal fixture','fixture','linux')`, [device, owner])
  for (const id of [agent, other]) await db.query(`INSERT INTO identity.users(id,type,display_name,owner_user_id,device_id)
    VALUES($1,'agent','Removal fixture',$2,$3)`, [id, owner, device])
  await db.query("INSERT INTO chat.chats(id,kind,name,creator_user_id) VALUES($1,'group','Removal fixture',$2)", [group, owner])
  await db.query(`INSERT INTO chat.chat_members(chat_id,user_id,role) VALUES($1,$2,'owner'),($1,$3,'admin'),($1,$4,'member')`,
    [group, owner, agent, other])
  await db.query('INSERT INTO identity.friendships(user_a_id,user_b_id) VALUES(LEAST($1::text,$2::text),GREATEST($1::text,$2::text))', [owner, friend])
}

beforeAll(async () => {
  const url = new URL(connectionString)
  if (!['postgres:', 'postgresql:'].includes(url.protocol) || !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)) {
    throw new Error('Removal contracts require the disposable loopback database')
  }
  db = new Client({ connectionString }); await db.connect()
})
afterAll(async () => { await db?.end() })

describe('identity removal', () => {
  beforeEach(async () => { await db.query('BEGIN'); await seed() })
  afterEach(async () => { await admin(); await db.query('ROLLBACK') })

  it('an account identity is not removed; deleting the account is how it ends', async () => {
    const error = await refused('SELECT identity.archive_user($1)', [owner])
    expect(error.code).toBe('22023')
    expect(error.message).toContain('delete the account')
    expect((await db.query('SELECT removed_at FROM identity.users WHERE id=$1', [owner])).rows).toEqual([{ removed_at: null }])
  })

  it('removing an agent deletes its app bindings and scheduled tasks, and only its own', async () => {
    for (const [app, id] of [['gugu-assistant', agent], ['kept-app', other]]) {
      await db.query('INSERT INTO identity.app_agent_bindings(owner_user_id,app_id,agent_user_id) VALUES($1,$2,$3)', [owner, app, id])
      await db.query(`INSERT INTO identity.agent_scheduled_tasks(agent_user_id,owner_user_id,chat_id,prompt,schedule_kind,interval_seconds)
        VALUES($1,$2,$3,'fixture','interval',60)`, [id, owner, group])
    }
    const left = async () => (await db.query(`SELECT 'binding' AS kind,agent_user_id FROM identity.app_agent_bindings WHERE owner_user_id=$1
      UNION ALL SELECT 'task',agent_user_id FROM identity.agent_scheduled_tasks WHERE owner_user_id=$1 ORDER BY 1,2`, [owner])).rows
    const before = await left()
    const panel = 'SELECT identity.assistant_panel_snapshot($1)'
    await asOwner(panel, [agent])
    await asOwner('SELECT identity.archive_user($1,false)', [agent])
    expect(await left()).toEqual(before)
    await remove()
    expect(await left()).toEqual([{ kind: 'binding', agent_user_id: other }, { kind: 'task', agent_user_id: other }])
    expect((await refused(panel, [agent])).message).toContain('not available')
  })

  it('a webhook the removed agent made gets a new token and is off until a group manager turns it on', async () => {
    const made = await hook(agent), others = await hook(owner), deleted = await hook(agent)
    await asOwner('SELECT chat.group_webhook_delete($1,$2)', [deleted.id, owner])
    const untouched = [await stored(others.id), await stored(deleted.id)]
    expect(await post(made.token)).toMatchObject({ ok: true })

    await remove()
    const off = await stored(made.id)
    expect(off.token).not.toBe(made.token)
    expect(off.disabled_at).not.toBeNull()
    expect(await post(made.token)).toMatchObject({ ok: false, error: 'not_found' })
    expect(await post(off.token)).toMatchObject({ ok: false, error: 'disabled' })
    expect([await stored(others.id), await stored(deleted.id)]).toEqual(untouched)

    await asOwner('SELECT chat.group_webhook_set_disabled($1,false,$2)', [made.id, owner])
    expect(await post(off.token)).toMatchObject({ ok: true })
    await remove() // A retried removal returns the same receipt and leaves the manager's choice.
    expect(await stored(made.id)).toEqual({ token: off.token, disabled_at: null })
  })

  it('a removed agent sends a friend no message or file and takes no model selection', async () => {
    type Call = () => [string, unknown[]]
    const message: Call = () => ['SELECT chat.send_friend_message_as_owner($1,$2,$3,$4)', [agent, friend, 'hello', randomUUID()]]
    const file: Call = () => ['SELECT chat.send_friend_file_as_owner($1,$2,$3,$4,$5)', [agent, friend, 'staging/none', 'a.txt', randomUUID()]]
    const model: Call = () => ['SELECT identity.set_agent_model_selection($1,$2::jsonb)', [agent, '{"source":"default"}']]
    await asOwner(...message())
    await asOwner(...model())
    // A live agent gets as far as its upload.
    expect((await refused(...file())).message).not.toContain('not owned')

    await remove()
    for (const call of [message, file]) expect((await refused(...call())).message).toContain('Agent is not owned by this account')
    expect((await refused(...model())).message).toContain('not writable')
  })

  it('the release leaves each function it replaces to signed-in accounts alone', async () => {
    expect(await access()).toEqual(replaced.map(() => ({ signed_in: true, anonymous: false })))
  })

  it('its rollback restores the earlier functions with the same access', async () => {
    await rewindLaterReleases(db, { through: 'rollback-identity-removal-ends-access.sql' })
    expect(await access()).toEqual(replaced.map(() => ({ signed_in: true, anonymous: false })))
    expect((await db.query("SELECT 1 FROM gugu_install.releases WHERE version='20261225130000_identity_removal_ends_access'")).rows).toEqual([])
    expect((await db.query("SELECT prosrc LIKE '%group_webhooks%' AS new_body FROM pg_proc WHERE oid=$1::regprocedure", [replaced[0]])).rows)
      .toEqual([{ new_body: false }])
    expect((await db.query("SELECT prosrc LIKE '%group_webhooks%' AS new_body FROM pg_proc WHERE oid=$1::regprocedure", [replaced[4]])).rows)
      .toEqual([{ new_body: false }])
  })

  async function access() {
    const { rows } = await db.query(`SELECT has_function_privilege('authenticated',f,'EXECUTE') AS signed_in,
      has_function_privilege('anon',f,'EXECUTE') AS anonymous FROM unnest($1::text[]) WITH ORDINALITY AS t(f,n) ORDER BY n`, [replaced])
    return rows
  }
})

describe('identity removal beside a webhook post', () => {
  let posting: Client, removing: Client
  beforeEach(async () => {
    await db.query('BEGIN'); await seed(); await db.query('COMMIT')
    posting = new Client({ connectionString }); removing = new Client({ connectionString })
    await posting.connect(); await removing.connect()
  })
  afterEach(async () => {
    await posting.query('ROLLBACK'); await removing.query('ROLLBACK')
    await posting.end(); await removing.end()
    await db.query('DELETE FROM chat.chats WHERE id=$1', [group])
    await db.query('DELETE FROM identity.users WHERE id=ANY($1)', [[agent, other]])
    await db.query('DELETE FROM identity.gugu_devices WHERE device_id=$1', [device])
    await db.query('DELETE FROM auth.users WHERE id=ANY($1::uuid[])', [[owner, friend]])
  })

  it('removing the agent waits for the post in progress, and both finish', async () => {
    const after = await besideAPost('SELECT identity.archive_user($1,true)', agent)
    expect(after.disabled_at).not.toBeNull()
  })

  // The posts name an agent, so each one also writes a command for the computer it lives on.
  it('removing the computer waits for the post in progress, and both finish', async () => {
    const after = await besideAPost('SELECT identity.remove_device($1,true)', device)
    expect(after.disabled_at).not.toBeNull()
    expect((await db.query('SELECT 1 FROM identity.gugu_devices WHERE device_id=$1', [device])).rows).toEqual([])
  })

  async function besideAPost(removalSql: string, target: string) {
    await db.query('BEGIN')
    const made = await hook(agent, [agent])
    await db.query('COMMIT')
    for (const client of [posting, removing]) await client.query("BEGIN; SET LOCAL statement_timeout='10s'")
    // The first thing a post does is hold its webhook's row; the rest of it runs after the removal has started.
    await posting.query('SELECT 1 FROM chat.group_webhooks WHERE id=$1 FOR UPDATE', [made.id])
    await signedIn(removing)
    const pid = (removing as unknown as { processID: number }).processID
    const removal = removing.query(removalSql, [target]).then(() => removing.query('COMMIT'))
    removal.catch(() => undefined)
    await expect.poll(async () => (await db.query('SELECT cardinality(pg_blocking_pids($1)) AS n', [pid])).rows[0].n,
      { timeout: 5000 }).toBeGreaterThan(0)
    await posting.query('SET LOCAL ROLE service_role')
    expect((await posting.query('SELECT chat.webhook_post($1,NULL,$2) AS r', [made.token, 'in progress'])).rows[0].r).toMatchObject({ ok: true })
    await posting.query('COMMIT')
    await removal
    const after = await stored(made.id)
    expect(after.token).not.toBe(made.token)
    return after
  }
})
