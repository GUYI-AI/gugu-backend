import { randomUUID } from 'node:crypto'
import { createClient, type SupabaseClient } from '@supabase/supabase-js'
import { Client } from 'pg'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { handleBotApiRequest, rpcCall, type Envelope } from '../../../supabase/functions/bot-api/handler'
import { botWaits } from '../../../supabase/functions/bot-api/updates'

/**
 * 20261225113000_bot_get_updates_waits over a real Realtime: bot-api's handler and its waits (updates.ts) as the edge function
 * runs them, with the service key, against committed rows. What each read decides is groupBots.test.ts.
 */
const url = (process.env.GUGU_INTEGRATION_SUPABASE_URL ?? '').trim()
const service = (process.env.GUGU_INTEGRATION_SERVICE_ROLE_KEY ?? '').trim()
const anon = (process.env.VITE_SUPABASE_ANON_KEY ?? '').trim()
const TOPIC = 'gugu:bot-updates'
const owner = randomUUID(), group = randomUUID(), password = 'Waits-fixture-pw1' // gitleaks:allow -- disposable loopback Auth fixture
let db: Client, edge: SupabaseClient, member: SupabaseClient
let memberId = '', bots: Array<{ agent_user_id: string; token: string }> = []
let call: ReturnType<typeof rpcCall>, waits: ReturnType<typeof botWaits>

async function poll(bot: { token: string }, args: Record<string, unknown>, signal?: AbortSignal) {
  const response = await handleBotApiRequest(new Request(`https://project.example/functions/v1/bot-api/bot${bot.token}/getUpdates`,
    { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(args), signal }), call,
  async () => { throw new Error('no file read') }, undefined, undefined, waits)
  return { at: performance.now(), status: response.status, body: await response.json() as Envelope & { result: any[] } }
}
const say = async (to: string, content = 'hello') => {
  await db.query('INSERT INTO chat.messages(id,chat_id,sender_user_id,content,content_type,to_user_ids) VALUES($1,$2,$3,$4,$5,$6)',
    [randomUUID(), group, owner, content, 'text', [to]])
  return performance.now()
}
const signal = (bot: string) => db.query('SELECT chat_private.bot_api_signal($1)', [bot])
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
const status = (client: SupabaseClient, config: { private: boolean }, heard: unknown[] = []) => {
  const channel = client.channel(TOPIC, { config }).on('broadcast', { event: 'updates' }, ({ payload }) => { heard.push(payload) })
  return new Promise<{ status: string; channel: typeof channel }>((resolve) => { channel.subscribe((state) => resolve({ status: state, channel })) })
}

beforeAll(async () => {
  const database = new URL(process.env.GUGU_INTEGRATION_DATABASE_URL ?? '')
  if (![new URL(url).hostname, database.hostname].every((host) => ['127.0.0.1', 'localhost', '[::1]'].includes(host))) throw new Error('Bot waits require loopback Supabase')
  db = new Client({ connectionString: database.href }); await db.connect()
  edge = createClient(url, service, { auth: { persistSession: false, autoRefreshToken: false } })
  const created = await edge.auth.admin.createUser({ email: `${randomUUID()}@bot-waits.invalid`, password, email_confirm: true })
  if (created.error) throw created.error
  memberId = created.data.user.id
  member = createClient(url, anon, { auth: { persistSession: false, autoRefreshToken: false } })
  const signedIn = await member.auth.signInWithPassword({ email: created.data.user.email!, password })
  if (signedIn.error) throw signedIn.error
  await member.realtime.setAuth(signedIn.data.session.access_token)
  await db.query(`INSERT INTO auth.users(id,aud,role,email,created_at,updated_at) VALUES($1,'authenticated','authenticated',$2,now(),now())`, [owner, `${owner}@bot-waits.invalid`])
  await db.query("INSERT INTO chat.chats(id,kind,name,creator_user_id) VALUES($1,'group','Waits',$2)", [group, owner])
  await db.query("INSERT INTO chat.chat_members(chat_id,user_id,role) VALUES($1,$2,'owner'),($1,$3,'member')", [group, owner, memberId])
  for (const name of ['One', 'Two']) {
    await db.query('BEGIN')
    await db.query('SET LOCAL ROLE authenticated')
    await db.query("SELECT set_config('request.jwt.claims',$1,true)", [JSON.stringify({ sub: owner, role: 'authenticated' })])
    bots.push((await db.query('SELECT * FROM identity.create_group_bot($1,$2)', [group, name])).rows[0])
    await db.query('COMMIT')
  }
  call = rpcCall((fn, args) => edge.schema('chat').rpc(fn, args))
  waits = botWaits(() => edge as never)
  // A cold Realtime opens its database-broadcast stream after the first join; what is written before is never delivered.
  const probe = await waits('probe', new AbortController().signal)
  for (const end = Date.now() + 30_000; ; ) {
    await signal('probe')
    if (await probe.next(Date.now() + 250)) break
    if (Date.now() > end) throw new Error('Realtime delivered no database broadcast within 30 s')
  }
  probe.close()
}, 60_000)

afterAll(async () => {
  await edge?.removeAllChannels(); await member?.removeAllChannels()
  await db?.query('DELETE FROM chat.chats WHERE id=$1', [group])
  await db?.query('DELETE FROM identity.users WHERE id=ANY($1)', [bots.map((bot) => bot.agent_user_id)])
  await db?.query('DELETE FROM auth.users WHERE id=ANY($1)', [[owner, memberId].filter(Boolean)])
  await db?.end()
}, 60_000)

describe('getUpdates with a timeout over Realtime', () => {
  it('answers within a second of the message, not at its timeout, and only the bot it is for', async () => {
    const [one, two] = bots, started = performance.now()
    const mine = poll(one, { timeout: 20 }), theirs = poll(two, { timeout: 3 })
    await pause(1000)
    const sent = await say(one.agent_user_id, 'for one')
    const answer = await mine
    expect(answer.body.result.map((update) => update.message.text)).toEqual(['for one'])
    expect(answer.at - sent).toBeLessThan(1000)
    const other = await theirs
    expect(other.body).toEqual({ ok: true, result: [] })
    expect(other.at - started).toBeGreaterThanOrEqual(2900)
    await poll(one, { offset: answer.body.result[0].update_id + 1 })
  })

  it('is woken when the message is committed, not before, so the read it is woken for finds it', async () => {
    const [bot] = bots, waiting = poll(bot, { timeout: 8 }), early = vi.fn()
    void waiting.then(early)
    await pause(700)
    await db.query('BEGIN')
    await say(bot.agent_user_id, 'committed late')
    await pause(1500)
    expect(early).not.toHaveBeenCalled()
    await db.query('COMMIT')
    const committed = performance.now(), answer = await waiting
    expect(answer.body.result.map((update) => update.message.text)).toEqual(['committed late'])
    expect(answer.at - committed).toBeLessThan(1000)
    await poll(bot, { timeout: 1, offset: answer.body.result[0].update_id + 1 })
  })

  it('a second wait ends the first with 409 at once, and gets the message', async () => {
    const [bot] = bots, first = poll(bot, { timeout: 20 })
    await pause(700)
    const started = performance.now(), second = poll(bot, { timeout: 20 }), ended = await first
    expect(ended).toMatchObject({ status: 409, body: { ok: false, error_code: 409 } })
    expect(ended.at - started).toBeLessThan(2000)
    await say(bot.agent_user_id, 'for the second')
    const answer = await second
    expect(answer.body.result.map((update) => update.message.text)).toEqual(['for the second'])
    await poll(bot, { timeout: 1, offset: answer.body.result[0].update_id + 1 })
  })

  it('of a new bot\'s first two waits at the same moment, the second takes the first one\'s place and signals it', async () => {
    const [bot] = bots, second = new Client({ connectionString: process.env.GUGU_INTEGRATION_DATABASE_URL })
    const wait = (client: Client, id: string, more = {}) => client.query('SELECT chat.bot_api_call($1,$2,$3) AS r',
      [bot.token, 'getUpdates', { wait: id, seconds: 20, ...more }]).then(({ rows }) => rows[0].r as Envelope)
    const signals = async () => (await db.query("SELECT 1 FROM realtime.messages WHERE topic=$1 AND payload->>'bot'=$2", [TOPIC, bot.agent_user_id])).rowCount
    const a = randomUUID(), b = randomUUID()
    await second.connect()
    try {
      await db.query('DELETE FROM chat.bot_polls WHERE agent_user_id=$1', [bot.agent_user_id])
      const before = await signals()
      await db.query('BEGIN')
      expect(await wait(db, a)).toEqual({ ok: true, result: [] })
      // The first has not committed: the second finds no wait of it yet, and must not settle that before it has.
      const later = wait(second, b)
      await pause(300)
      await db.query('COMMIT')
      expect(await later).toEqual({ ok: true, result: [] })
      expect(await signals()).toBe(before! + 1)
      expect(await wait(db, a, { again: true })).toMatchObject({ ok: false, error_code: 409 })
      expect(await wait(db, b, { again: true })).toEqual({ ok: true, result: [] })
    } finally { await second.end() }
  })

  it('switching the bot off ends its wait at once, with 403', async () => {
    const [, bot] = bots, waiting = poll(bot, { timeout: 20 })
    await pause(700)
    const started = performance.now()
    await db.query('UPDATE identity.bot_tokens SET disabled_at=now() WHERE agent_user_id=$1', [bot.agent_user_id])
    const ended = await waiting
    expect(ended.status).toBe(403)
    expect(ended.at - started).toBeLessThan(2000)
    await db.query('UPDATE identity.bot_tokens SET disabled_at=NULL WHERE agent_user_id=$1', [bot.agent_user_id])
  })

  it('a channel Realtime closes is joined again: the wait under way still gets its message at once', async () => {
    const [bot] = bots, waiting = poll(bot, { timeout: 20 })
    await pause(700)
    // As at an expired token: the server says why and closes the channel, which the client does not join again itself.
    const [channel] = edge.getChannels()
    void channel.send({ type: 'access_token', access_token: 'not a token' } as never) // never acknowledged
    for (const end = Date.now() + 5000; edge.getChannels().includes(channel) && Date.now() < end;) await pause(20)
    expect(edge.getChannels()).not.toContain(channel)
    await pause(1500)
    const sent = await say(bot.agent_user_id, 'after the close'), answer = await waiting
    expect(answer.body.result.map((update) => update.message.text)).toEqual(['after the close'])
    expect(answer.at - sent).toBeLessThan(1000)
    await poll(bot, { timeout: 1, offset: answer.body.result[0].update_id + 1 })
  })

  it('a wait holds no database transaction and no lock', async () => {
    const [bot] = bots, waiting = poll(bot, { timeout: 2 })
    await pause(1000)
    await db.query('BEGIN')
    expect((await db.query('SELECT wait_id IS NOT NULL AS waiting FROM chat.bot_polls WHERE agent_user_id=$1 FOR UPDATE NOWAIT', [bot.agent_user_id])).rows)
      .toEqual([{ waiting: true }])
    await db.query('ROLLBACK')
    expect((await waiting).body).toEqual({ ok: true, result: [] })
  })

  it('no client can listen to the signals, or send one', async () => {
    const [bot] = bots, heard: unknown[] = []
    expect((await status(member, { private: true }, heard)).status).toBe('CHANNEL_ERROR')
    await member.removeAllChannels()
    // The same name as a public channel is another channel: it hears nothing, and what it sends wakes no wait.
    const open = await status(member, { private: false }, heard)
    const wait = await waits(bot.agent_user_id, new AbortController().signal)
    await open.channel.send({ type: 'broadcast', event: 'updates', payload: { bot: bot.agent_user_id } })
    expect(await wait.next(Date.now() + 1500)).toBe(false)
    await signal(bot.agent_user_id)
    expect(await wait.next(Date.now() + 5000)).toBe(true)
    wait.close()
    await pause(300)
    expect(heard).toEqual([])
    // Neither through the table that carries them.
    await db.query('BEGIN')
    await db.query('SET LOCAL ROLE authenticated')
    await db.query("SELECT set_config('request.jwt.claims',$1,true),set_config('realtime.topic',$2,true)", [JSON.stringify({ sub: memberId, role: 'authenticated' }), TOPIC])
    expect((await db.query('SELECT 1 FROM realtime.messages WHERE topic=$1', [TOPIC])).rows).toEqual([])
    await expect(db.query("INSERT INTO realtime.messages(topic,extension,event,payload,private) VALUES($1,'broadcast','updates','{}',true)", [TOPIC])).rejects.toMatchObject({ code: '42501' })
    await db.query('ROLLBACK')
  })
})
