import { randomUUID } from 'node:crypto'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

/**
 * An account is erased while the others keep using its conversations (20261225094600). Each case holds one member's
 * transaction at the point where it has taken its first lock, lets the erasure run into it, then lets the member finish:
 * both must complete. Without the order this release takes, the deadlock detector ends one of the two.
 */
const url = process.env.GUGU_INTEGRATION_DATABASE_URL ?? process.env.GUGU_DATABASE_URL ?? ''
let db: pg.Client, x: pg.Client, y: pg.Client
const users: string[] = [], chats: string[] = []
beforeAll(async () => {
  const parsed = new URL(url)
  if (!['postgres:', 'postgresql:'].includes(parsed.protocol) || !['localhost', '127.0.0.1', '[::1]'].includes(parsed.hostname)) {
    throw new Error('erasureWhileOthersSend requires disposable loopback PostgreSQL')
  }
  db = new pg.Client({ connectionString: url }); x = new pg.Client({ connectionString: url }); y = new pg.Client({ connectionString: url })
  for (const client of [db, x, y]) { await client.connect(); await client.query("SET statement_timeout='20s'") }
})
afterAll(async () => {
  await db.query('DELETE FROM chat.chats WHERE id=ANY($1::text[])', [chats])
  await db.query('DELETE FROM auth.users WHERE id::text=ANY($1::text[])', [users])
  await Promise.all([db.end(), x.end(), y.end()])
})

/** A group of an owner (with a device and one agent on it) and two other people; the agent has been sent one message. */
async function world() {
  const [owner, peer, third] = [randomUUID(), randomUUID(), randomUUID()]
  const agent = randomUUID(), device = 'erasing-' + randomUUID(), group = randomUUID(), toAgent = randomUUID()
  users.push(owner, peer, third); chats.push(group)
  for (const id of [owner, peer, third]) {
    await db.query("INSERT INTO auth.users(id,aud,role,email) VALUES ($1,'authenticated','authenticated',$2)", [id, id + '@erasing.invalid'])
  }
  await db.query("INSERT INTO identity.gugu_devices(device_id,user_id,label,hostname,platform) VALUES ($1,$2,'t','t','linux')", [device, owner])
  await db.query("INSERT INTO identity.users(id,type,display_name,owner_user_id,device_id) VALUES ($1,'agent','t',$2,$3)", [agent, owner, device])
  await db.query("INSERT INTO chat.chats(id,kind,name,creator_user_id) VALUES ($1,'group','t',$2)", [group, owner])
  await db.query("INSERT INTO chat.chat_members(chat_id,user_id,role) SELECT $1,u,CASE WHEN u=$2 THEN 'owner' ELSE 'member' END FROM unnest($3::text[]) u",
    [group, owner, [owner, agent, peer, third]])
  await db.query("INSERT INTO chat.messages(id,chat_id,sender_user_id,content,to_user_ids) VALUES ($1,$2,$3,'hi',$4)", [toAgent, group, peer, [agent]])
  return { owner, peer, agent, device, group, toAgent }
}

async function eraseDuring(owner: string, member: string, first: () => Promise<unknown>, rest: () => Promise<unknown>) {
  const pid = (await y.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0]!.pid
  await x.query('BEGIN')
  try {
    await x.query("SELECT set_config('request.jwt.claims',$1,true)", [JSON.stringify({ sub: member, role: 'authenticated' })])
    await first()
    const erasure = y.query('DELETE FROM auth.users WHERE id=$1', [owner]).then(() => 'erased', (e: { code?: string }) => e.code)
    await expect.poll(async () => (await db.query<{ n: number }>('SELECT cardinality(pg_blocking_pids($1)) AS n', [pid])).rows[0]!.n,
      { timeout: 10_000 }).toBeGreaterThan(0)
    const finished = await rest().then(() => x.query('COMMIT')).then(() => 'committed', (e: { code?: string }) => e.code)
    expect([finished, await erasure]).toEqual(['committed', 'erased'])
  } finally { await x.query('ROLLBACK') }
}

describe('an account erased while others use its conversations', () => {
  it('a send to one of its agents', async () => {
    const { owner, peer, agent, device, group } = await world()
    const send = () => x.query('INSERT INTO chat.messages(id,chat_id,sender_user_id,content,to_user_ids) VALUES ($1,$2,$3,$4,$5)',
      [randomUUID(), group, peer, 'again', [agent]])
    await eraseDuring(owner, peer, async () => {
      await send()
      // The command for the agent is queued, in the account's name: the lock the send holds is the one at issue.
      const queued = await x.query<{ n: number }>('SELECT count(*)::int AS n FROM identity.gugu_device_commands WHERE device_id=$1', [device])
      expect(queued.rows[0]!.n).toBeGreaterThan(1)
    }, async () => {})
  })

  it('a group change, holding the conversation before its rows', async () => {
    const { owner, peer, group } = await world()
    await eraseDuring(owner, peer,
      () => x.query('SELECT chat.lock_lines(ARRAY[$1])', [group]),
      () => x.query("UPDATE chat.chats SET name='renamed' WHERE id=$1", [group]))
  })

  it('a read mark, holding the seat before the conversation', async () => {
    const { owner, peer, group } = await world()
    await eraseDuring(owner, peer,
      () => x.query('SELECT 1 FROM chat.chat_members WHERE chat_id=$1 AND user_id=$2 FOR NO KEY UPDATE', [group, peer]),
      () => x.query('SELECT * FROM chat.mark_read($1,1)', [group]))
  })

  it('an edit of a message to its agent, holding the message before the conversation', async () => {
    const { owner, peer, toAgent } = await world()
    await eraseDuring(owner, peer,
      () => x.query('SELECT 1 FROM chat.messages WHERE id=$1 FOR NO KEY UPDATE', [toAgent]),
      () => x.query("UPDATE chat.messages SET content='edited', edited_at=now() WHERE id=$1", [toAgent]))
  })

  it('a new agent still joins the group it was made for', async () => {
    const { owner, device, group } = await world()
    const made = randomUUID()
    await x.query('BEGIN')
    await x.query('SET LOCAL ROLE authenticated')
    await x.query("SELECT set_config('request.jwt.claims',$1,true)", [JSON.stringify({ sub: owner, role: 'authenticated' })])
    const { rows } = await x.query<{ group_chat_id: string; prior_group_state: string }>(
      `SELECT * FROM identity.provision_taskpage_agent($1,'Claude','serial','claude-code',$2,NULL,$3,$4,'Project','Claude')`,
      [made, device, group, randomUUID()])
    await x.query('COMMIT')
    expect(rows[0]).toMatchObject({ group_chat_id: group, prior_group_state: 'active' })
    const seat = await db.query('SELECT 1 FROM chat.chat_members WHERE chat_id=$1 AND user_id=$2', [group, made])
    expect(seat.rows).toHaveLength(1)
  })
})
