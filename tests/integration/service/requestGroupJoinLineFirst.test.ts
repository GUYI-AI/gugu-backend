import { randomUUID } from 'node:crypto'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

/**
 * 20261214022600: chat.request_group_join takes the conversation's line before the chats row, like a
 * message: the line, then the row. Before it, an open-mode join locked the row first (chat.enforce_group_member_limit) and
 * took the line after (chat.apply_agent_flood_rule), so a join and a message in one group deadlocked. The concurrency
 * case commits its fixture and removes it. This file runs in the serial group (the rollback replaces the function).
 */
const url = () => new URL(process.env.GUGU_INTEGRATION_DATABASE_URL ?? '').href
let db: pg.Client
beforeAll(async () => {
  if (!['localhost', '127.0.0.1', '[::1]'].includes(new URL(url()).hostname)) throw Error('requestGroupJoinLineFirst requires disposable loopback PostgreSQL')
  db = new pg.Client({ connectionString: url() }); await db.connect()
})
afterAll(async () => { await db?.end() })

/** An open public group with its owner, and a person who may join it by its token. */
async function openGroup(c: pg.Client) {
  const [owner, joiner] = [randomUUID(), randomUUID()]
  await c.query("INSERT INTO auth.users(id,email) SELECT id::uuid, id || '@join-line.invalid' FROM unnest($1::text[]) id", [[owner, joiner]])
  await c.query("INSERT INTO identity.users(id,type,display_name) SELECT id,'human','join line' FROM unnest($1::text[]) id ON CONFLICT (id) DO NOTHING", [[owner, joiner]])
  const g = randomUUID()
  const { public_id: publicId, join_token: token } = (await c.query(
    "INSERT INTO chat.chats(id,kind,name,creator_user_id,join_mode) VALUES ($1,'group','join line',$2,'open') RETURNING public_id, join_token", [g, owner])).rows[0]
  await c.query("INSERT INTO chat.chat_members(chat_id,user_id,role) VALUES ($1,$2,'owner')", [g, owner])
  return { g, owner, joiner, publicId: publicId as number, token: token as string }
}
async function asUser(c: pg.Client, user: string) {
  await c.query("SELECT set_config('request.jwt.claims',$1,true)", [JSON.stringify({ sub: user, role: 'authenticated' })])
  await c.query('SET LOCAL ROLE authenticated')
}
const pid = async (c: pg.Client) => (await c.query('SELECT pg_backend_pid() AS p')).rows[0].p as number
/** Whether waiter is queued on holder for a lock, all in one observation, within about 1 s. */
async function waitsOn(waiter: number, holder: number, locktype?: string): Promise<boolean> {
  for (let i = 0; i < 40; i++) {
    const { rows } = await db.query('SELECT 1 FROM pg_locks WHERE pid = $1 AND NOT granted AND ($3::text IS NULL OR locktype = $3) AND $2 = ANY(pg_blocking_pids($1))', [waiter, holder, locktype ?? null])
    if (rows.length) return true
    await new Promise(resolve => setTimeout(resolve, 25))
  }
  return false
}

describe('a join and a message in one group', () => {
  it('the join waits for the line before it locks the chats row, so the message goes through and both commit', async () => {
    const [sender, joining] = [new pg.Client({ connectionString: url() }), new pg.Client({ connectionString: url() })]
    await sender.connect(); await joining.connect()
    const f = await openGroup(db)
    let join: Promise<string> | undefined
    // Both process ids before the join is sent: a query on a busy connection waits behind it.
    const [senderPid, joiningPid] = [await pid(sender), await pid(joining)]
    try {
      // The message's first step: the line (messages_a_lock_line). Its row step (chat.assign_message_seq) comes with the insert.
      await sender.query('BEGIN'); await sender.query("SET LOCAL statement_timeout = '5s'")
      await sender.query('SELECT chat.lock_lines(ARRAY[$1])', [f.g])
      await joining.query('BEGIN'); await joining.query("SET LOCAL statement_timeout = '5s'")
      await asUser(joining, f.joiner)
      join = joining.query('SELECT chat.request_group_join($1,$2,NULL) AS outcome', [f.publicId, f.token]).then(r => r.rows[0].outcome as string)
      expect(await waitsOn(joiningPid, senderPid, 'advisory')).toBe(true)
      // The join holds no lock on the chats row while it waits: the message's row step goes through.
      await sender.query("INSERT INTO chat.messages(id,chat_id,sender_user_id,content) VALUES ($1,$2,$3,'m')", [randomUUID(), f.g, f.owner])
      await sender.query('COMMIT')
      expect(await join).toBe('joined')
      await joining.query('COMMIT')
      expect((await db.query('SELECT role FROM chat.chat_members WHERE chat_id=$1 AND user_id=$2', [f.g, f.joiner])).rows).toEqual([{ role: 'member' }])
    } finally {
      await sender.query('ROLLBACK').catch(() => undefined)
      await join?.catch(() => undefined)
      await joining.query('ROLLBACK').catch(() => undefined)
      await db.query('DELETE FROM chat.chats WHERE id=$1', [f.g])
      await db.query('DELETE FROM auth.users WHERE id = ANY($1::uuid[])', [[f.owner, f.joiner]])
      await sender.end(); await joining.end()
    }
  })
})

describe('a join and a settings change in one group', () => {
  // A settings change takes the group's line, then writes the chats row (as chat.update_group_as does). A join that
  // waits on that line follows the settings committed by the time it has the line, not the ones it read before.
  it.each([
    ['approval', "join_mode = 'approval'", 'pending'],
    ['a closed link', 'invite_link_enabled = false', 'refused'],
  ])('a change to %s committed while the join waits is the one it follows', async (_what, change, outcome) => {
    const [admin, joining] = [new pg.Client({ connectionString: url() }), new pg.Client({ connectionString: url() })]
    await admin.connect(); await joining.connect()
    const f = await openGroup(db)
    let join: Promise<string> | undefined
    const [adminPid, joiningPid] = [await pid(admin), await pid(joining)]
    try {
      await admin.query('BEGIN'); await admin.query("SET LOCAL statement_timeout = '5s'")
      await admin.query('SELECT chat.lock_lines(ARRAY[$1])', [f.g])
      await admin.query(`UPDATE chat.chats SET ${change} WHERE id = $1`, [f.g])
      await joining.query('BEGIN'); await joining.query("SET LOCAL statement_timeout = '5s'")
      await asUser(joining, f.joiner)
      join = joining.query('SELECT chat.request_group_join($1,$2,NULL) AS outcome', [f.publicId, f.token])
        .then(r => r.rows[0].outcome as string, (error: Error) => `refused: ${error.message}`)
      expect(await waitsOn(joiningPid, adminPid)).toBe(true)
      await admin.query('COMMIT')
      const answer = await join
      await joining.query(answer.startsWith('refused') ? 'ROLLBACK' : 'COMMIT')
      if (outcome === 'refused') expect(answer).toBe('refused: 邀请链接已关闭')
      else expect(answer).toBe(outcome)
      expect((await db.query('SELECT 1 FROM chat.chat_members WHERE chat_id=$1 AND user_id=$2', [f.g, f.joiner])).rows).toEqual([])
      expect((await db.query("SELECT status FROM chat.group_join_requests WHERE chat_id=$1 AND requester_user_id=$2", [f.g, f.joiner])).rows)
        .toEqual(outcome === 'pending' ? [{ status: 'pending' }] : [])
    } finally {
      await admin.query('ROLLBACK').catch(() => undefined)
      await join?.catch(() => undefined)
      await joining.query('ROLLBACK').catch(() => undefined)
      await db.query('DELETE FROM chat.chats WHERE id=$1', [f.g])
      await db.query('DELETE FROM auth.users WHERE id = ANY($1::uuid[])', [[f.owner, f.joiner]])
      await admin.end(); await joining.end()
    }
  })
})
