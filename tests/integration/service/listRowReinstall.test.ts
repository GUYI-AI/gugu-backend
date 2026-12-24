import { randomUUID } from 'node:crypto'
import pg from 'pg'
import { afterAll, beforeAll, expect, it } from 'vitest'

let db: pg.Client
beforeAll(async () => {
  const url = new URL(process.env.GUGU_INTEGRATION_DATABASE_URL ?? '')
  if (!['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)) throw new Error('Dedicated loopback fixture required')
  db = new pg.Client({ connectionString: url.href })
  await db.connect()
})
afterAll(async () => { await db?.end() })

async function group() {
  const id = randomUUID(), owner = randomUUID(), viewer = randomUUID()
  await db.query("INSERT INTO auth.users(id,email) SELECT u::uuid,u || '@list-reinstall.invalid' FROM unnest($1::text[]) u", [[owner, viewer]])
  await db.query("INSERT INTO chat.chats(id,kind,name,creator_user_id) VALUES ($1,'group','reinstall',$2)", [id, owner])
  await db.query("INSERT INTO chat.chat_members(chat_id,user_id,role) VALUES ($1,$2,'owner'),($1,$3,'member')", [id, owner, viewer])
  await db.query("SELECT set_config('request.jwt.claims',$1,true)", [JSON.stringify({ sub: viewer, role: 'authenticated' })])
  await db.query("INSERT INTO chat.messages(id,chat_id,sender_user_id,content) VALUES ($1,$2,$3,'hello')", [randomUUID(), id, owner])
  await db.query('SET CONSTRAINTS ALL IMMEDIATE')
  return [id, viewer, owner] as const
}

async function fixtureClients(run: (id: string, viewer: string, owner: string, read: pg.Client, erase: pg.Client) => Promise<void>) {
  const client = () => new pg.Client({ connectionString: process.env.GUGU_INTEGRATION_DATABASE_URL })
  const peers = [client(), client()] as const
  let seeded: Awaited<ReturnType<typeof group>> | undefined
  try {
    await db.query('BEGIN')
    seeded = await group()
    await db.query('COMMIT')
    await Promise.all(peers.map(async c => { await c.connect(); await c.query("SET statement_timeout='10s'") }))
    await run(...seeded, ...peers)
  } finally {
    await Promise.all(peers.map(c => c.end()))
    await db.query('ROLLBACK')
    if (seeded) {
      const [id, viewer, owner] = seeded
      await db.query('DELETE FROM chat.chats WHERE id=$1', [id])
      await db.query('DELETE FROM auth.users WHERE id=ANY($1::uuid[])', [[viewer, owner]])
      await db.query('DELETE FROM chat.account_revision_heads WHERE user_id=ANY($1::text[])', [[viewer, owner]])
    }
  }
}

it('commits the first read of a pre-existing seat while Auth erasure waits for it', async () => {
  await fixtureClients(async (id, viewer, owner, read, erase) => {
    // Simulate a group that already had an event head when seat versions were installed.
    await db.query('DELETE FROM chat_private.list_row_versions WHERE chat_id=$1 AND user_id=$2', [id, viewer])
    const pid = async (c: pg.Client) => (await c.query('SELECT pg_backend_pid() AS pid')).rows[0].pid
    const pids = [await pid(read), await pid(erase)]
    await read.query('BEGIN')
    await read.query("SELECT set_config('request.jwt.claims',$1,true)", [JSON.stringify({ sub: viewer, role: 'authenticated' })])
    await read.query('SET LOCAL ROLE authenticated')
    await read.query('SELECT * FROM chat.mark_read($1,1,NULL)', [id])
    const erased = erase.query('DELETE FROM auth.users WHERE id=$1', [viewer]).then(r => r.rowCount, error => error)
    const deadline = Date.now() + 5000
    while (!(await db.query('SELECT $1::int = ANY(pg_blocking_pids($2)) AS waiting', pids)).rows[0].waiting) {
      if (Date.now() >= deadline) throw new Error('Erasure did not reach the held membership')
      await new Promise(resolve => setTimeout(resolve, 20))
    }
    await read.query('COMMIT')
    expect(await erased).toBe(1)
    const remaining = async () => (await db.query('SELECT user_id FROM chat_private.list_row_versions WHERE chat_id=$1', [id])).rows
    expect(await remaining()).toEqual([{ user_id: owner }])
    await db.query('DELETE FROM chat.chats WHERE id=$1', [id])
    expect(await remaining()).toEqual([])
  })
})

it('creates the missing event head before either concurrent seat gets its first version', async () => {
  await fixtureClients(async (id, viewer, owner, a, b) => {
    await db.query('DELETE FROM chat.chat_event_heads WHERE chat_id=$1', [id])
    const versions = async () => (await db.query('SELECT v FROM chat_private.list_row_versions WHERE chat_id=$1 ORDER BY user_id', [id])).rows
    expect(await versions()).toEqual([])
    const toggle = (c: pg.Client, user: string) => c.query('UPDATE chat.chat_members SET is_pinned=NOT is_pinned WHERE chat_id=$1 AND user_id=$2', [id, user])
    await Promise.all([toggle(a, viewer), toggle(b, owner)])
    expect((await db.query('SELECT 1 FROM chat.chat_event_heads WHERE chat_id=$1', [id])).rowCount).toBe(1)
    const before = await versions()
    expect(before).toHaveLength(2)
    await Promise.all([toggle(a, viewer), toggle(b, owner)])
    expect(await versions()).toEqual(before.map(r => ({ v: String(BigInt(r.v) + 1n) })))
  })
})
