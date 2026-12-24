// #420: an agent targeted by a webhook post (or listening actively to an untargeted one) is woken with an agent.deliver
// whose sender is null, because a webhook message has no sender. The device runs identity.recheck_device_command_execution
// before executing it, and that recheck used to accept a null sender only for a server system row, so every webhook
// delivery ended as a final refusal ("Message not delivered") and the agent never woke.
//   · a targeted agent's delivery passes the recheck (refused before the fix);
//   · an active listener's delivery of an untargeted post passes too;
//   · control: a message whose sender was erased (#2051) is still refused.
// Loopback PostgreSQL from `GUGU_INTEGRATION_DATABASE_URL`; each case runs in BEGIN…ROLLBACK.
import { randomUUID } from 'node:crypto'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

const url = process.env.GUGU_INTEGRATION_DATABASE_URL ?? ''
let db: pg.Client
beforeAll(async () => {
  const target = new URL(url)
  if (!['postgres:', 'postgresql:'].includes(target.protocol) || !['localhost', '127.0.0.1', '[::1]'].includes(target.hostname)) {
    throw new Error('Webhook delivery contracts require an installed disposable loopback backend')
  }
  db = new pg.Client({ connectionString: url }); await db.connect()
  await db.query("SET statement_timeout='20s'")
})
afterAll(async () => { await db?.end() })

async function inRollback(body: () => Promise<void>) {
  await db.query('BEGIN')
  try { await body() } finally { await db.query('ROLLBACK') }
}

interface Room { owner: string; agent: string; listener: string; group: string; device: string }
async function seedRoom(): Promise<Room> {
  const room: Room = { owner: randomUUID(), agent: randomUUID(), listener: randomUUID(), group: randomUUID(),
    device: `dev-webhook-${randomUUID()}` }
  await db.query("INSERT INTO identity.users(id,type,display_name) VALUES($1,'human','群主')", [room.owner])
  await db.query("INSERT INTO identity.gugu_devices(device_id,user_id,label,hostname,platform) VALUES($1,$2,'webhook','webhook','linux')",
    [room.device, room.owner])
  for (const [id, name] of [[room.agent, 'Codex 1'], [room.listener, 'Claude 2']]) {
    await db.query("INSERT INTO identity.users(id,type,display_name,owner_user_id,device_id,desired_status) VALUES($1,'agent',$2,$3,$4,'online')",
      [id, name, room.owner, room.device])
  }
  await db.query("INSERT INTO chat.chats(id,kind,name,creator_user_id) VALUES($1,'group','告警群',$2)", [room.group, room.owner])
  await db.query("UPDATE chat.chats SET created_at=now()-interval '1 hour' WHERE id=$1", [room.group])
  await db.query("INSERT INTO chat.chat_members(chat_id,user_id,role) VALUES($1,$2,'owner')", [room.group, room.owner])
  await db.query(`INSERT INTO chat.chat_members(chat_id,user_id,role,listen_mode,notification_level)
    VALUES($1,$2,'member','passive','all'),($1,$3,'member','active','all')`, [room.group, room.agent, room.listener])
  return room
}

async function asRole<Row>(role: 'authenticated' | 'service_role', sub: string | null, sql: string, values: unknown[]): Promise<Row[]> {
  await db.query('SAVEPOINT as_role')
  try {
    await db.query("SELECT set_config('request.jwt.claims',$1,true), set_config('role',$2,true)",
      [JSON.stringify(sub ? { sub, role } : { role }), role])
    const { rows } = await db.query(sql, values)
    await db.query('RELEASE SAVEPOINT as_role')
    return rows as Row[]
  } catch (error) {
    await db.query('ROLLBACK TO SAVEPOINT as_role')
    throw error
  } finally {
    await db.query("SELECT set_config('role','postgres',true), set_config('request.jwt.claims','',true)")
  }
}

async function webhookPost(room: Room, targets: string[], content: string): Promise<string> {
  const [hook] = await asRole<{ token: string }>('authenticated', room.owner,
    'SELECT token FROM chat.group_webhook_create($1,$2,$3,$4)', [room.group, 'CI 告警', targets, room.owner])
  const [{ result }] = await asRole<{ result: { ok: boolean; message_id: string } }>('service_role', null,
    'SELECT chat.webhook_post($1,$2,$3) AS result', [hook!.token, null, content])
  expect(result.ok).toBe(true)
  return result.message_id
}

/** The device claims the agent.deliver this message enqueued for the agent (same shape as claimDeviceCommand). */
async function claimDeliveryFor(agent: string, messageId: string): Promise<{ id: string; claimToken: string }> {
  const claimToken = randomUUID()
  const { rows } = await db.query<{ id: string; sender: string | null }>(
    `UPDATE identity.gugu_device_commands SET status='running', claim_token=$3
      WHERE type='agent.deliver' AND status='pending' AND payload->>'agent_user_id'=$1 AND payload->>'message_id'=$2
      RETURNING id, payload->>'sender_user_id' AS sender`,
    [agent, messageId, claimToken])
  expect(rows, `message ${messageId} should enqueue exactly one delivery for ${agent}`).toHaveLength(1)
  expect(rows[0]!.sender).toBeNull()
  return { id: rows[0]!.id, claimToken }
}

/** The recheck the device runs before executing, as the owner (the RPC recheckDeviceCommandExecution calls). */
async function recheck(room: Room, command: { id: string; claimToken: string }): Promise<boolean> {
  const [row] = await asRole<{ ok: boolean }>('authenticated', room.owner,
    'SELECT identity.recheck_device_command_execution($1::uuid,$2::uuid) AS ok', [command.id, command.claimToken])
  return row!.ok
}

describe('#420 webhook messages reach the agents they wake', () => {
  it('a targeted agent’s delivery passes the device recheck', async () => {
    await inRollback(async () => {
      const room = await seedRoom()
      const message = await webhookPost(room, [room.agent], 'CI 挂了')
      expect(await recheck(room, await claimDeliveryFor(room.agent, message))).toBe(true)
    })
  })

  it('an active listener’s delivery of an untargeted post passes too', async () => {
    await inRollback(async () => {
      const room = await seedRoom()
      const message = await webhookPost(room, [], '部署完成')
      expect(await recheck(room, await claimDeliveryFor(room.listener, message))).toBe(true)
    })
  })

  it('control: a message whose sender was erased is still refused', async () => {
    await inRollback(async () => {
      const room = await seedRoom()
      const id = `erased-${randomUUID()}`
      await db.query(`INSERT INTO chat.messages(id,chat_id,sender_user_id,content,content_type) VALUES($1,$2,$3,'hi','text')`,
        [id, room.group, room.owner])
      await db.query(`UPDATE chat.messages SET sender_user_id=NULL WHERE id=$1`, [id])
      await db.query(`UPDATE identity.gugu_device_commands SET payload=payload||'{"sender_user_id":null}'::jsonb
        WHERE type='agent.deliver' AND payload->>'message_id'=$1`, [id])
      const command = await claimDeliveryFor(room.listener, id)
      await expect(recheck(room, command)).rejects.toThrow('device command context does not match message')
    })
  })
})
