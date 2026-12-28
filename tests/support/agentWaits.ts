import { randomUUID } from 'node:crypto'
import type pg from 'pg'

/** Two groups holding an owner and their agent, a peer and the peer's agent; every agent has a device. Inside the caller's transaction. */
export async function waitsWorld(db: pg.Client) {
  const [owner, peer, outsider, agent, peerAgent, group, otherGroup] = Array.from({ length: 7 }, () => randomUUID())
  const people = [owner, peer, outsider]
  await db.query("INSERT INTO auth.users(id,email) SELECT id::uuid, id || '@waits.invalid' FROM unnest($1::text[]) id", [people])
  await db.query("INSERT INTO identity.users(id,type,display_name) SELECT id,'human','waits' FROM unnest($1::text[]) id ON CONFLICT (id) DO NOTHING", [people])
  for (const [id, parent] of [[agent, owner], [peerAgent, peer]]) {
    const device = `waits-${id}`
    await db.query("INSERT INTO identity.gugu_devices(device_id,user_id,label,hostname,platform) VALUES ($1,$2::uuid,'t','t','linux')", [device, parent])
    await db.query("INSERT INTO identity.users(id,type,display_name,owner_user_id,device_id) VALUES ($1,'agent','waits agent',$2,$3)", [id, parent, device])
  }
  for (const chat of [group, otherGroup]) {
    await db.query("INSERT INTO chat.chats(id,kind,name,creator_user_id) VALUES ($1,'group','waits',$2)", [chat, owner])
    await db.query("INSERT INTO chat.chat_members(chat_id,user_id,role) SELECT $1,u,CASE WHEN u=$2 THEN 'owner' ELSE 'member' END FROM unnest($3::text[]) u",
      [chat, owner, [owner, peer, agent, peerAgent]])
  }
  await db.query('SET CONSTRAINTS ALL IMMEDIATE')

  /** As a signed-in account, keeping what it writes. */
  async function run<T>(user: string, sql: string, values: unknown[] = []): Promise<T[]> {
    await db.query('SAVEPOINT account')
    try {
      await db.query("SELECT set_config('request.jwt.claims',$1,true)", [JSON.stringify({ sub: user, role: 'authenticated' })])
      await db.query('SET LOCAL ROLE authenticated')
      const { rows } = await db.query(sql, values)
      await db.query('RESET ROLE')
      await db.query('RELEASE SAVEPOINT account')
      return rows as T[]
    } catch (error) {
      await db.query('ROLLBACK TO SAVEPOINT account')
      throw error
    }
  }
  const send = async (options: { chat?: string; from?: string; to?: string; whisper?: boolean } = {}) => {
    const id = randomUUID()
    await db.query('INSERT INTO chat.messages(id,chat_id,sender_user_id,content,to_user_ids,is_whisper) VALUES ($1,$2,$3,$4,$5,$6)',
      [id, options.chat ?? group, options.from ?? owner, 'waits', [options.to ?? agent], options.whisper ?? false])
    return id
  }
  /** What a host writes when it settles the command of this message, on the account of the agent's owner. */
  const settle = async (messageId: string, outcome: { status?: 'done' | 'error'; reason?: string } = {}) => {
    const status = outcome.status ?? 'error'
    const rows = await run(owner, `UPDATE identity.gugu_device_commands SET status=$2, result=$3, completed_at=clock_timestamp()
      WHERE type='agent.deliver' AND payload->>'message_id'=$1 AND payload->>'agent_user_id'=$4 RETURNING id`,
    [messageId, status, JSON.stringify(status === 'error' ? { reason: outcome.reason ?? 'undelivered' } : {}), agent])
    if (rows.length !== 1) throw new Error(`expected one deliver command, got ${rows.length}`)
  }
  const chatOf = async (messageId: string) => (await db.query('SELECT chat_id FROM chat.messages WHERE id=$1', [messageId])).rows[0].chat_id as string
  const read = async (messageId: string) => run(owner, 'SELECT identity.mark_read_on_deliver($1,$2,$3)', [await chatOf(messageId), messageId, agent])
  /** The chat notice a host posts about the agent's messages. */
  const notice = async (messageId: string, reason: string) => {
    const id = randomUUID()
    await run(owner, `INSERT INTO chat.messages(id,chat_id,sender_user_id,content,content_type,client_message_id)
      VALUES ($1,$2,$3,'notice','system',$4)`, [id, await chatOf(messageId), agent, `turn-failure:${id}:${reason}`])
  }
  const waits = async () => (await db.query('SELECT message_id, agent_user_id FROM chat.message_agent_waits WHERE agent_user_id = ANY($1) ORDER BY message_id', [[agent, peerAgent]]))
    .rows.map(row => [row.message_id as string, row.agent_user_id as string])
    .sort()
  const row = async (messageId: string) => (await db.query('SELECT chat.message_row($1) AS r', [messageId])).rows[0].r as { waiting_agents?: string[] }
  const ev = async (messageId: string) => Number((await db.query('SELECT ev FROM chat.message_events WHERE message_id=$1', [messageId])).rows[0].ev)
  return { owner, peer, outsider, agent, peerAgent, group, otherGroup, run, send, settle, read, notice, waits, row, ev }
}
