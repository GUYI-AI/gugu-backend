import { randomUUID } from 'node:crypto'
import pg from 'pg'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'

/**
 * 20261214021700: chat.message_row carries wakes, the agents a message woke (chat.message_agent_wakes), ordered, always
 * present. Every reader of the row gets what its REST read of chat.message_agent_wakes gives it. Each test runs in a
 * transaction that is rolled back; this file runs in the serial group (the rollback replaces message_row).
 */
let db: pg.Client
beforeAll(async () => {
  const url = new URL(process.env.GUGU_INTEGRATION_DATABASE_URL ?? '')
  if (!['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) throw Error('messageRowWakes requires disposable loopback PostgreSQL')
  db = new pg.Client({ connectionString: url.href }); await db.connect()
})
beforeEach(async () => { await db.query('BEGIN'); await db.query("SET LOCAL statement_timeout='20s'") })
afterEach(async () => { await db.query('ROLLBACK') })
afterAll(async () => { await db?.end() })

async function as<T>(user: string, sql: string, values: unknown[] = []): Promise<T[]> {
  await db.query('SAVEPOINT reader')
  try {
    await db.query("SELECT set_config('request.jwt.claims',$1,true)", [JSON.stringify({ sub: user, role: 'authenticated' })])
    await db.query('SET LOCAL ROLE authenticated')
    return (await db.query(sql, values)).rows as T[]
  } finally { await db.query('ROLLBACK TO SAVEPOINT reader') }
}
async function world() {
  const [owner, peer, outsider] = [randomUUID(), randomUUID(), randomUUID()]
  await db.query("INSERT INTO auth.users(id,email) SELECT id::uuid, id || '@wakes.invalid' FROM unnest($1::text[]) id", [[owner, peer, outsider]])
  await db.query("INSERT INTO identity.users(id,type,display_name) SELECT id,'human','wakes' FROM unnest($1::text[]) id ON CONFLICT (id) DO NOTHING", [[owner, peer, outsider]])
  const agents: string[] = []
  for (let i = 0; i < 3; i++) {
    const agent = randomUUID(), device = `wakes-${agent}`; agents.push(agent)
    await db.query("INSERT INTO identity.gugu_devices(device_id,user_id,label,hostname,platform) VALUES ($1,$2::uuid,'t','t','linux')", [device, owner])
    await db.query("INSERT INTO identity.users(id,type,display_name,owner_user_id,device_id) VALUES ($1,'agent','wakes agent',$2,$3)", [agent, owner, device])
  }
  const g = randomUUID()
  await db.query("INSERT INTO chat.chats(id,kind,name,creator_user_id) VALUES ($1,'group','wakes',$2)", [g, owner])
  await db.query("INSERT INTO chat.chat_members(chat_id,user_id,role) SELECT $1,u,CASE WHEN u=$2 THEN 'owner' ELSE 'member' END FROM unnest($3::text[]) u", [g, owner, [owner, peer, ...agents]])
  await db.query('SET CONSTRAINTS ALL IMMEDIATE')
  return { owner, peer, outsider, agents: agents.sort(), g }
}
const send = async (g: string, from: string, to: string[] | null, whisper = false) => {
  const id = randomUUID()
  await db.query('INSERT INTO chat.messages(id,chat_id,sender_user_id,content,to_user_ids,is_whisper) VALUES ($1,$2,$3,$4,$5,$6)', [id, g, from, 'wakes', to, whisper])
  return id
}
const rest = (user: string, id: string) =>
  as<{ agent_user_id: string }>(user, 'SELECT agent_user_id FROM chat.message_agent_wakes WHERE message_id=$1 ORDER BY agent_user_id', [id]).then(r => r.map(x => x.agent_user_id))
const row = async (id: string) => (await db.query<{ r: { wakes: string[] } }>('SELECT chat.message_row($1) AS r', [id])).rows[0]!.r

describe('message rows carry the agents a message woke', () => {
  it('equals the REST read of message_agent_wakes for every reader; [] when it woke none', async () => {
    const w = await world()
    const called = await send(w.g, w.owner, [w.agents[0]!, w.agents[2]!])
    const all = await send(w.g, w.peer, ['*'])
    const none = await send(w.g, w.agents[0]!, [])
    expect((await row(called)).wakes).toEqual([w.agents[0], w.agents[2]].sort())
    expect((await row(none)).wakes).toEqual([])
    for (const id of [called, all, none]) {
      for (const reader of [w.owner, w.peer]) expect((await row(id)).wakes).toEqual(await rest(reader, id))
    }
  })

  it('a whisper\'s wakes reach no one the whisper does not', async () => {
    const w = await world()
    const whisper = await send(w.g, w.owner, [w.agents[1]!], true)
    expect((await row(whisper)).wakes).toEqual([w.agents[1]])
    // The peer is not a recipient: neither the REST read nor any answer that carries rows gives it the whisper.
    expect(await rest(w.peer, whisper)).toEqual([])
    const [open] = await as<{ o: any }>(w.peer, 'SELECT chat.open_chat($1) AS o', [w.g])
    expect(JSON.stringify(open!.o)).not.toContain(whisper)
    expect(await rest(w.outsider, whisper)).toEqual([])
  })

  it('open_chat, changed_in, events_since and the channel message event carry wakes', async () => {
    const w = await world()
    const id = await send(w.g, w.owner, ['*'])
    await db.query('SET CONSTRAINTS ALL IMMEDIATE')
    const [open] = await as<{ o: any }>(w.peer, 'SELECT chat.open_chat($1) AS o', [w.g])
    expect(open!.o.latest.find((m: any) => m.id === id).wakes).toEqual(w.agents)
    const [changed] = await as<{ c: any }>(w.peer, 'SELECT chat.changed_in($1, 0, 100, 0) AS c', [w.g])
    expect(JSON.stringify(changed!.c)).toContain(`"wakes":${JSON.stringify(w.agents)}`)
    const since = await as<{ e: any }>(w.peer, 'SELECT chat.events_since($1, 0) AS e', [w.g])
    expect(JSON.stringify(since)).toContain(`"wakes":${JSON.stringify(w.agents)}`)
    const event = (await db.query<{ payload: any }>(
      "SELECT payload FROM realtime.messages WHERE topic=$1 AND event='message'", [`chat:${w.g}`])).rows
      .map(r => r.payload).find(p => p.row?.id === id)
    expect(event.row.wakes).toEqual(w.agents)
  })
})

/** Every message row (an object with this id and wakes) anywhere in an answer. */
function rowsOf(value: unknown, id: string): { wakes: unknown; deleted_at: unknown }[] {
  if (Array.isArray(value)) return value.flatMap(v => rowsOf(v, id))
  if (value && typeof value === 'object') {
    const o = value as Record<string, unknown>
    return [...(o.id === id && 'wakes' in o ? [o as any] : []), ...Object.values(o).flatMap(v => rowsOf(v, id))]
  }
  return []
}

describe('a deleted message', () => {
  it('goes out as a tombstone with wakes [] on the channel, open_chat changed, events_since and changed_in; a live row keeps them', async () => {
    const w = await world()
    const gone = await send(w.g, w.owner, [w.agents[0]!, w.agents[2]!]), kept = await send(w.g, w.owner, ['*'])
    await db.query('SET CONSTRAINTS ALL IMMEDIATE')
    const [first] = await as<{ o: any }>(w.peer, "SELECT chat.open_chat($1,0,'[]') AS o", [w.g])
    const ev = first!.o.ev
    expect(rowsOf(first!.o.latest, gone)[0]!.wakes).toEqual([w.agents[0], w.agents[2]].sort())
    await db.query('UPDATE chat.messages SET deleted_at=now() WHERE id=$1', [gone])
    await db.query('SET CONSTRAINTS ALL IMMEDIATE')
    // What the message_agent_wakes REST read gives anyone now: nothing.
    for (const reader of [w.owner, w.peer]) expect(await rest(reader, gone)).toEqual([])
    const channel = (await db.query<{ payload: any }>("SELECT payload FROM realtime.messages WHERE topic=$1 AND event='message'", [`chat:${w.g}`])).rows
      .map(r => r.payload.row).filter(r => r?.id === gone && r.deleted_at !== null)
    const [open] = await as<{ o: any }>(w.peer, 'SELECT chat.open_chat($1,2,$2) AS o', [w.g, JSON.stringify([{ from_seq: 1, to_seq: 2, ev }])])
    const [since] = await as<{ e: any }>(w.peer, 'SELECT chat.events_since($1,$2) AS e', [w.g, ev])
    const [range] = await as<{ c: any }>(w.peer, 'SELECT chat.changed_in($1,1,2,$2) AS c', [w.g, ev])
    for (const [exit, rows] of [['channel', channel], ['open_chat changed', rowsOf(open!.o.changed, gone)], ['events_since', rowsOf(since!.e, gone)],
      ['changed_in', rowsOf(range!.c, gone)]] as const) {
      expect(rows.length, exit).toBeGreaterThan(0)
      for (const r of rows) expect([r.deleted_at === null, r.wakes], exit).toEqual([false, []])
    }
    // The unchanged live message keeps its wakes, as its REST read does.
    expect((await row(kept)).wakes).toEqual(w.agents)
    expect(await rest(w.peer, kept)).toEqual(w.agents)
    expect(rowsOf(open!.o.changed, kept)).toEqual([])
  })
})
