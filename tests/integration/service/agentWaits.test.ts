import { randomUUID } from 'node:crypto'
import pg from 'pg'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { waitsWorld } from '../../support/agentWaits'

/**
 * 20261226178100_agent_waits: which messages wait on an agent no running instance holds, recorded from the command result a
 * host writes and cleared once the agent is held or has the message. Every test is rolled back.
 */
let db: pg.Client
beforeAll(async () => {
  const url = new URL(process.env.GUGU_INTEGRATION_DATABASE_URL ?? '')
  if (!['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) throw Error('agentWaits requires disposable loopback PostgreSQL')
  db = new pg.Client({ connectionString: url.href }); await db.connect()
})
beforeEach(async () => { await db.query('BEGIN'); await db.query("SET LOCAL statement_timeout='20s'") })
afterEach(async () => { await db.query('ROLLBACK') })
afterAll(async () => { await db?.end() })

describe('waits recorded from a settled deliver command', () => {
  it('records the message, changes it, and shows it only to those who read the message', async () => {
    const w = await waitsWorld(db)
    const id = await w.send()
    const before = await w.ev(id)
    await w.settle(id)
    expect(await w.waits()).toEqual([[id, w.agent]])
    expect((await w.row(id)).waiting_agents).toEqual([w.agent])
    expect(await w.ev(id)).toBeGreaterThan(before)
    const read = 'SELECT agent_user_id FROM chat.message_agent_waits WHERE message_id=$1'
    expect(await w.run(w.peer, read, [id])).toEqual([{ agent_user_id: w.agent }])
    expect(await w.run(w.outsider, read, [id])).toEqual([])
    await expect(w.run(w.owner, 'INSERT INTO chat.message_agent_waits VALUES ($1,$2)', [id, w.agent])).rejects.toThrow(/permission denied/)
  })

  it('records nothing for a whisper, another outcome, or a message the agent has read', async () => {
    const w = await waitsWorld(db)
    await w.settle(await w.send({ whisper: true }))
    await w.settle(await w.send(), { reason: 'notAdmitted' })
    await w.settle(await w.send(), { status: 'done' })
    const read = await w.send()
    await w.read(read)
    await w.settle(read)
    expect(await w.waits()).toEqual([])
  })

  it('records only for a message that woke that account\'s own agent', async () => {
    const w = await waitsWorld(db)
    const id = await w.send()
    // An account writes its own command rows, and can name any message in one.
    const [command] = await w.run<{ id: string }>(w.peer, `INSERT INTO identity.gugu_device_commands(user_id,device_id,type,payload)
      VALUES ($1::uuid,$2,'agent.deliver',jsonb_build_object('agent_user_id',$3::text,'message_id',$4::text)) RETURNING id`,
    [w.peer, `waits-${w.peerAgent}`, w.peerAgent, id])
    await w.run(w.peer, `UPDATE identity.gugu_device_commands SET status='error', result='{"reason":"undelivered"}' WHERE id=$1`, [command!.id])
    expect(await w.waits()).toEqual([])
  })
})

describe('waits cleared once the agent is held or has the message', () => {
  it('goes with the agent\'s read receipt, not with a person\'s', async () => {
    const w = await waitsWorld(db)
    const first = await w.send(), second = await w.send()
    await w.settle(first)
    await w.settle(second)
    await w.run(w.peer, 'SELECT identity.mark_read_on_deliver($1,$2,$3)', [w.group, second, w.peer])
    expect(await w.waits()).toHaveLength(2)
    const before = await w.ev(second)
    await w.read(second)
    expect(await w.waits()).toEqual([[first, w.agent]])
    expect((await w.row(second)).waiting_agents).toEqual([])
    expect(await w.ev(second)).toBeGreaterThan(before)
  })

  it('goes when the agent\'s read position passes it without a receipt, up to that position only', async () => {
    const w = await waitsWorld(db)
    const first = await w.send(), second = await w.send(), there = await w.send({ chat: w.otherGroup })
    for (const id of [first, second, there]) await w.settle(id)
    const seq = Number((await db.query('SELECT seq FROM chat.messages WHERE id=$1', [first])).rows[0].seq)
    await w.run(w.peer, 'SELECT * FROM chat.mark_read($1,$2)', [w.group, seq + 1])
    expect(await w.waits()).toHaveLength(3)
    await w.run(w.owner, 'SELECT * FROM chat.mark_read($1,$2,$3)', [w.group, seq, w.agent])
    expect(await w.waits()).toEqual([[second, w.agent], [there, w.agent]].sort())
  })

  it('goes, in that conversation only, with a notice from the agent that is not "undelivered"', async () => {
    const w = await waitsWorld(db)
    const here = await w.send(), there = await w.send({ chat: w.otherGroup })
    await w.settle(here)
    await w.settle(there)
    await w.notice(here, 'undelivered')
    expect(await w.waits()).toHaveLength(2)
    await w.notice(here, 'notAdmitted')
    expect(await w.waits()).toEqual([[there, w.agent]])
  })

  it('goes, in that conversation only, when the owner says a host holds the agent', async () => {
    const w = await waitsWorld(db)
    const here = await w.send(), there = await w.send({ chat: w.otherGroup })
    await w.settle(here)
    await w.settle(there)
    await expect(w.run(w.peer, 'SELECT identity.clear_agent_waits($1,$2)', [w.agent, w.group])).rejects.toThrow(/not writable/)
    await w.run(w.owner, 'SELECT identity.clear_agent_waits($1,$2)', [w.agent, w.group])
    expect(await w.waits()).toEqual([[there, w.agent]])
  })
})
