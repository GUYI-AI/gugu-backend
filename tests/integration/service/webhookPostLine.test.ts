// chat.webhook_post takes its conversation's line before it reads the conversation and its members, so a leave, a removal
// or a close has either committed and is seen, or waits for the message. It takes the computers it may wake before the
// line, in the order a message insert does. Each case holds one side open in a real transaction while the other runs.
import { randomUUID } from 'node:crypto'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

const url = new URL(process.env.GUGU_INTEGRATION_DATABASE_URL ?? '')
let admin: pg.Client
const owners: string[] = []
const open = async () => { const client = new pg.Client({ connectionString: url.href }); await client.connect(); return client }

beforeAll(async () => {
  if (!['postgres:', 'postgresql:'].includes(url.protocol) || !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)) {
    throw new Error('webhookPostLine requires disposable loopback PostgreSQL')
  }
  admin = await open()
})
afterAll(async () => {
  await admin.query('DELETE FROM chat.chats WHERE source_chat_id IN (SELECT id FROM chat.chats WHERE creator_user_id=ANY($1::text[]))', [owners])
  await admin.query('DELETE FROM chat.chats WHERE creator_user_id=ANY($1::text[])', [owners])
  await admin.query('DELETE FROM identity.users WHERE owner_user_id=ANY($1::text[])', [owners])
  await admin.query('DELETE FROM identity.gugu_devices WHERE user_id=ANY($1::uuid[])', [owners])
  await admin.query('DELETE FROM auth.users WHERE id=ANY($1::uuid[])', [owners])
  await admin.end()
})

/** Begins a transaction as a signed-in person, or as the webhook endpoint when `user` is null, and runs one statement. */
async function run(client: pg.Client, user: string | null, sql: string, values: unknown[]) {
  const role = user ? 'authenticated' : 'service_role'
  await client.query('BEGIN')
  await client.query("SELECT set_config('request.jwt.claims',$1,true)", [JSON.stringify(user ? { sub: user, role } : { role })])
  await client.query(`SET LOCAL ROLE ${role}`)
  return (await client.query(sql, values)).rows
}
async function committed(user: string, sql: string, values: unknown[]) {
  const client = await open()
  try {
    const rows = await run(client, user, sql, values)
    await client.query('COMMIT')
    return rows
  } finally { await client.end() }
}

type Posted = { ok: boolean; message_id?: string; error?: string }
const POST = 'SELECT chat.webhook_post($1,NULL,$2) AS result'

async function waits(pid: number, ended: () => boolean) {
  for (const until = Date.now() + 5_000; Date.now() < until;) {
    if ((await admin.query<{ n: number }>('SELECT cardinality(pg_blocking_pids($1)) n', [pid])).rows[0]!.n > 0) return
    if (ended()) throw new Error('the call ended without waiting')
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  throw new Error('the call never waited')
}
/** `first` runs and stays uncommitted; `second` has to wait for it. `then` is what the first session does before it commits. */
async function overlap<A, B>(first: (client: pg.Client) => Promise<A>, second: (client: pg.Client) => Promise<B>,
  then: (client: pg.Client) => Promise<unknown> = async () => {}) {
  const [a, b] = [await open(), await open()]
  try {
    const held = await first(a)
    const pid = (await b.query<{ pid: number }>('SELECT pg_backend_pid() pid')).rows[0]!.pid
    let ended = false
    const running = second(b).then(async answer => { ended = true; await b.query('COMMIT'); return answer })
    running.catch(() => { ended = true })
    await waits(pid, () => ended)
    await then(a)
    await a.query('COMMIT')
    return [held, await running] as const
  } finally { await Promise.all([a, b].map(client => client.end())) }
}

interface World { owner: string; member: string; other: string; agent: string; device: string; group: string; topic: string }
async function world(): Promise<World> {
  const [owner, member, other] = [randomUUID(), randomUUID(), randomUUID()]
  owners.push(owner, member, other)
  for (const id of [owner, member, other]) {
    await admin.query("INSERT INTO auth.users(id,aud,role,email) VALUES ($1,'authenticated','authenticated',$2)", [id, `${id}@hooks.example.invalid`])
  }
  const device = 'hook-' + randomUUID(), agent = randomUUID(), group = randomUUID()
  await admin.query("INSERT INTO identity.gugu_devices(device_id,user_id,label,hostname,platform) VALUES ($1,$2,'t','t','linux')", [device, owner])
  await admin.query(`INSERT INTO identity.users(id,type,display_name,owner_user_id,device_id,desired_status)
    VALUES ($1,'agent',$4,$2,$3,'online')`, [agent, owner, device, 'A ' + agent.slice(0, 8)])
  await admin.query("INSERT INTO chat.chats(id,kind,name,creator_user_id) VALUES ($1,'group','Hooks',$2)", [group, owner])
  await admin.query(`INSERT INTO chat.chat_members(chat_id,user_id,role)
    SELECT $1,u,CASE WHEN u=$2 THEN 'owner' ELSE 'member' END FROM unnest($3::text[]) u`, [group, owner, [owner, member, other, agent]])
  const [opened] = await committed(owner, "SELECT chat_id FROM chat.create_topic($1,NULL,'Builds',ARRAY[$2,$3,$4])", [group, member, other, agent])
  return { owner, member, other, agent, device, group, topic: opened.chat_id as string }
}
async function hook(w: World, chat: string, targets: string[]) {
  const [row] = await committed(w.owner, "SELECT token FROM chat.group_webhook_create($1,'Builds',$2,$3)", [chat, targets, w.owner])
  return row.token as string
}

const post = (token: string) => async (client: pg.Client) =>
  (await run(client, null, POST, [token, 'Build done']))[0].result as Posted
const call = (user: string, sql: string, values: unknown[]) => (client: pg.Client) => run(client, user, sql, values)
const leave = (w: World, chat: string, who: string, by = who) =>
  call(by, 'SELECT chat.remove_group_member_as($1,$2,$3)', [chat, who, by])
const seated = async (chat: string, who: string) =>
  (await admin.query('SELECT 1 FROM chat.active_members WHERE chat_id=$1 AND user_id=$2', [chat, who])).rows.length === 1
const sent = async (chat: string) => (await admin.query<{ to_user_ids: string[] | null }>(
  'SELECT to_user_ids FROM chat.messages WHERE chat_id=$1 AND via_webhook IS NOT NULL ORDER BY seq', [chat])).rows

describe('a webhook post beside a change of its conversation', () => {
  it.each([
    ['leaves the topic', (w: World) => leave(w, w.topic, w.member)],
    ['is removed from the group', (w: World) => leave(w, w.group, w.member, w.owner)],
  ])('the only recipient %s first: nothing is sent and they stay out', async (_, going) => {
    const w = await world()
    const token = await hook(w, w.topic, [w.member])
    const [, said] = await overlap(going(w), post(token))
    expect(said).toEqual({ ok: false, error: 'targets_left_group' })
    expect(await sent(w.topic)).toEqual([])
    expect(await seated(w.topic, w.member)).toBe(false)
  })

  it('one of two recipients leaves first: the message names the other and does not pull the leaver back', async () => {
    const w = await world()
    const token = await hook(w, w.topic, [w.member, w.other])
    const [, said] = await overlap(leave(w, w.topic, w.member), post(token))
    expect(said).toMatchObject({ ok: true })
    expect(await sent(w.topic)).toEqual([{ to_user_ids: [w.other] }])
    expect(await seated(w.topic, w.member)).toBe(false)
  })

  it('a leave that arrives during a post waits for the message, then takes effect', async () => {
    const w = await world()
    const token = await hook(w, w.topic, [w.member])
    const [said] = await overlap(post(token), leave(w, w.topic, w.member))
    expect(said).toMatchObject({ ok: true })
    expect(await sent(w.topic)).toEqual([{ to_user_ids: [w.member] }])
    expect(await seated(w.topic, w.member)).toBe(false)
  })

  it.each([
    ['the topic closes', 'topic', (w: World) => call(w.owner, 'SELECT chat.archive_topic_as($1,$2)', [w.topic, w.owner])],
    ['the source group is dissolved', 'topic', (w: World) => call(w.owner, 'SELECT chat.archive_group_as($1,$2)', [w.group, w.owner])],
    ['the group is dissolved', 'group', (w: World) => call(w.owner, 'SELECT chat.archive_group_as($1,$2)', [w.group, w.owner])],
  ] as const)('%s first: a post to the %s writes nothing', async (_, kind, closing) => {
    const w = await world()
    const token = await hook(w, w[kind], [])
    const [, said] = await overlap(closing(w), post(token))
    expect(said).toEqual({ ok: false, error: 'group_unavailable' })
    expect(await sent(w[kind])).toEqual([])
    expect((await admin.query('SELECT last_used_at FROM chat.group_webhooks WHERE chat_id=$1', [w[kind]])).rows)
      .toEqual([{ last_used_at: null }])
  })

  it('the agent of a private chat is removed first: the post answers as for a chat without one', async () => {
    const w = await world()
    const [opened] = await committed(w.owner, 'SELECT chat.open_dm($1) AS id', [w.agent])
    const token = await hook(w, opened.id as string, [])
    const [, said] = await overlap(call(w.owner, 'SELECT identity.remove_owned_agent($1)', [w.agent]), post(token))
    expect(said).toEqual({ ok: false, error: 'group_unavailable' })
    expect(await sent(opened.id as string)).toEqual([])
  })

  it('a post of another webhook waits for this one, so the limit of the conversation counts both', async () => {
    const w = await world()
    const [first, second, busy] = [await hook(w, w.topic, []), await hook(w, w.topic, []), await hook(w, w.topic, [])]
    // 59 of the 60 posts a conversation takes in a minute, all from a third webhook: neither of these is near its own 20.
    await admin.query(`INSERT INTO chat.messages(id,chat_id,content,content_type,via_webhook)
      SELECT gen_random_uuid()::text,$1,'earlier','text',w.id FROM chat.group_webhooks w, generate_series(1,59) WHERE w.token=$2`,
    [w.topic, busy])
    const [taken, refused] = await overlap(post(first), post(second))
    expect(taken).toMatchObject({ ok: true })
    expect(refused).toMatchObject({ ok: false, error: 'rate_limited' })
  })

  it('removing the computer of a recipient agent does not deadlock a post: the computer is taken before the line', async () => {
    const w = await world()
    const token = await hook(w, w.topic, [w.agent])
    // The first step of identity.remove_device, held while the post arrives; the call then goes on to the lines.
    const [, said] = await overlap(
      async client => {
        await client.query('BEGIN')
        await client.query('SELECT 1 FROM identity.gugu_devices WHERE device_id=$1 FOR UPDATE', [w.device])
      },
      post(token),
      async client => {
        await client.query("SELECT set_config('request.jwt.claims',$1,true)", [JSON.stringify({ sub: w.owner, role: 'authenticated' })])
        await client.query('SET LOCAL ROLE authenticated')
        await client.query('SELECT identity.remove_device($1,true)', [w.device])
      })
    expect(said).toEqual({ ok: false, error: 'targets_left_group' })
    expect(await sent(w.topic)).toEqual([])
  })
})
