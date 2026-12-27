// Webhook rows are taken before conversation lines. Deleting an account, or a removed agent's history, reaches webhook
// rows through their foreign keys, so both take them first. Each case holds a webhook row in a real transaction, starts
// the deletion, then takes the line of the conversation as the holder of that row would.
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { rewindLaterReleases } from '../../support/opsRollback'

const url = new URL(process.env.GUGU_INTEGRATION_DATABASE_URL ?? '')
const RELEASE = '20261226178900_webhook_rows_first'
let admin: pg.Client
const people: string[] = []
const groups: string[] = []
const open = async () => { const client = new pg.Client({ connectionString: url.href }); await client.connect(); return client }

beforeAll(async () => {
  if (!['postgres:', 'postgresql:'].includes(url.protocol) || !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)) {
    throw new Error('webhookRowsFirst requires disposable loopback PostgreSQL')
  }
  admin = await open()
})
afterAll(async () => {
  await admin.query('DELETE FROM chat.chats WHERE source_chat_id=ANY($1::text[])', [groups])
  await admin.query('DELETE FROM chat.chats WHERE id=ANY($1::text[])', [groups])
  await admin.query('DELETE FROM identity.users WHERE owner_user_id=ANY($1::text[])', [people])
  await admin.query('DELETE FROM identity.gugu_devices WHERE user_id=ANY($1::uuid[])', [people])
  await admin.query('DELETE FROM auth.users WHERE id=ANY($1::uuid[])', [people])
  await admin.end()
})

/** Begins a transaction as a signed-in person and runs one statement. */
async function as(client: pg.Client, user: string, sql: string, values: unknown[]) {
  await client.query('BEGIN')
  await client.query("SELECT set_config('request.jwt.claims',$1,true)", [JSON.stringify({ sub: user, role: 'authenticated' })])
  await client.query('SET LOCAL ROLE authenticated')
  return (await client.query(sql, values)).rows
}
async function committed(user: string, sql: string, values: unknown[]) {
  const client = await open()
  try {
    const rows = await as(client, user, sql, values)
    await client.query('COMMIT')
    return rows
  } finally { await client.end() }
}

interface World { owner: string; member: string; agent: string; group: string; topic: string }
async function world(): Promise<World> {
  const [owner, member] = [randomUUID(), randomUUID()]
  people.push(owner, member)
  for (const id of [owner, member]) {
    await admin.query("INSERT INTO auth.users(id,aud,role,email) VALUES ($1,'authenticated','authenticated',$2)", [id, `${id}@rows.example.invalid`])
  }
  const device = 'rows-' + randomUUID(), agent = randomUUID(), group = randomUUID()
  groups.push(group)
  await admin.query("INSERT INTO identity.gugu_devices(device_id,user_id,label,hostname,platform) VALUES ($1,$2,'t','t','linux')", [device, owner])
  await admin.query(`INSERT INTO identity.users(id,type,display_name,owner_user_id,device_id,desired_status)
    VALUES ($1,'agent',$4,$2,$3,'online')`, [agent, owner, device, 'A ' + agent.slice(0, 8)])
  await admin.query("INSERT INTO chat.chats(id,kind,name,creator_user_id) VALUES ($1,'group','Rows',$2)", [group, owner])
  await admin.query(`INSERT INTO chat.chat_members(chat_id,user_id,role)
    SELECT $1,u,CASE u WHEN $2 THEN 'owner' WHEN $3 THEN 'admin' ELSE 'member' END FROM unnest($4::text[]) u`,
  [group, owner, member, [owner, member, agent]])
  const [opened] = await committed(owner, "SELECT chat_id FROM chat.create_topic($1,NULL,'Builds',ARRAY[$2,$3])", [group, member, agent])
  return { owner, member, agent, group, topic: opened!.chat_id as string }
}
async function hook(maker: string, chat: string) {
  const [row] = await committed(maker, "SELECT id FROM chat.group_webhook_create($1,'Builds',ARRAY[]::text[],$2)", [chat, maker])
  return row!.id as string
}
/** The other person, an admin, makes a webhook and leaves, so the conversation goes with the owner's account and the webhook with it. */
async function madeByAnother(w: World, chat: string) {
  const id = await hook(w.member, chat)
  await committed(w.member, 'SELECT chat.remove_group_member_as($1,$2,$2)', [w.group, w.member])
  return id
}

async function waits(pid: number, ended: () => boolean) {
  for (const until = Date.now() + 5_000; Date.now() < until;) {
    if ((await admin.query<{ n: number }>('SELECT cardinality(pg_blocking_pids($1)) n', [pid])).rows[0]!.n > 0) return
    if (ended()) throw new Error('the deletion ended without waiting')
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  throw new Error('the deletion never waited')
}
/** Holds the webhook row, starts the deletion, and only then takes the line. Both transactions have to commit. */
async function besideARowHolder(webhook: string, chat: string, deletion: (client: pg.Client) => Promise<unknown>) {
  const [holder, deleter] = [await open(), await open()]
  try {
    await holder.query('BEGIN')
    expect((await holder.query('SELECT 1 FROM chat.group_webhooks WHERE id=$1 FOR UPDATE', [webhook])).rows).toHaveLength(1)
    const pid = (await deleter.query<{ pid: number }>('SELECT pg_backend_pid() pid')).rows[0]!.pid
    let ended = false
    const deleting = deletion(deleter).then(async () => { ended = true; await deleter.query('COMMIT') })
    deleting.catch(() => { ended = true })
    await waits(pid, () => ended)
    await holder.query('SELECT chat.lock_lines(ARRAY[$1])', [chat])
    await holder.query('COMMIT')
    await deleting
  } finally { await Promise.all([holder, deleter].map(client => client.end())) }
}

const deleteAccount = (id: string) => async (client: pg.Client) => {
  await client.query('BEGIN')
  await client.query('DELETE FROM auth.users WHERE id=$1', [id])
}
const webhooks = async (id: string) =>
  (await admin.query<{ created_by: string | null }>('SELECT created_by FROM chat.group_webhooks WHERE id=$1', [id])).rows

describe('a deletion that reaches webhook rows', () => {
  it.each(['group', 'topic'] as const)('account deletion waits for the row of a webhook it made in a %s', async kind => {
    const w = await world()
    const webhook = await hook(w.owner, w[kind])
    await besideARowHolder(webhook, w[kind], deleteAccount(w.owner))
    expect(await webhooks(webhook)).toEqual([{ created_by: null }])
  })

  it.each(['group', 'topic'] as const)('account deletion waits for the row of another maker in a %s it deletes', async kind => {
    const w = await world()
    const webhook = await madeByAnother(w, w[kind])
    await besideARowHolder(webhook, w[kind], deleteAccount(w.owner))
    expect(await webhooks(webhook)).toEqual([])
  })

  it('purging a removed agent\'s history waits for the row of a webhook in the private chat', async () => {
    const w = await world()
    const [opened] = await committed(w.owner, 'SELECT chat.open_dm($1) AS id', [w.agent])
    const chat = opened!.id as string
    groups.push(chat)
    const webhook = await hook(w.owner, chat)
    await committed(w.owner, 'SELECT identity.remove_owned_agent($1)', [w.agent])
    await besideARowHolder(webhook, chat, client => as(client, w.owner, 'SELECT identity.purge_owned_agent_history(ARRAY[$1])', [w.agent]))
    expect(await webhooks(webhook)).toEqual([])
  })
})

it('the release changes two functions; the rollback puts them back with their grants', async () => {
  const functions = async () => new Map((await admin.query<{ fn: string; definition: string; access: string }>(`SELECT
      p.oid::regprocedure::text fn, pg_get_functiondef(p.oid) definition, concat_ws(' ', p.proowner::regrole, p.proacl) access
    FROM pg_proc p WHERE p.prokind IN ('f','p') AND p.pronamespace IN (SELECT oid FROM pg_namespace WHERE nspname IN ('identity','chat','chat_private'))`))
    .rows.map(row => [row.fn, row]))
  await admin.query('BEGIN')
  try {
    await rewindLaterReleases(admin, RELEASE)
    const after = await functions()
    await rewindLaterReleases(admin, { through: 'rollback-webhook-rows-first.sql' })
    const before = await functions()
    const changed = [...after].filter(([fn, is]) => before.get(fn)?.definition !== is.definition).map(([fn]) => fn)
    expect(changed.sort()).toEqual(['identity.handle_deleted_auth_user()', 'identity.purge_owned_agent_history(text[])'])
    expect([...before.keys()].sort()).toEqual([...after.keys()].sort())
    for (const [fn, is] of before) expect(after.get(fn)!.access, fn).toBe(is.access)
    await admin.query(readFileSync(new URL(`../../../supabase/migrations/${RELEASE}.sql`, import.meta.url), 'utf8'))
    expect(await functions()).toEqual(after)
    expect((await admin.query(`SELECT has_function_privilege('authenticated','identity.purge_owned_agent_history(text[])','EXECUTE') purge,
      has_function_privilege('authenticated','identity.handle_deleted_auth_user()','EXECUTE') trigger`)).rows).toEqual([{ purge: true, trigger: false }])
  } finally { await admin.query('ROLLBACK') }
})
