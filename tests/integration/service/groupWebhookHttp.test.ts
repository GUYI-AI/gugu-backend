import { createClient } from '@supabase/supabase-js'
import { randomUUID } from 'node:crypto'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { handleWebhookRequest, rpcPost } from '../../../supabase/functions/group-webhook/handler'

let db: pg.Client
const api = process.env.GUGU_INTEGRATION_SUPABASE_URL ?? ''
const serviceKey = process.env.GUGU_INTEGRATION_SERVICE_ROLE_KEY ?? ''
const anonKey = process.env.VITE_SUPABASE_ANON_KEY ?? ''

beforeAll(async () => {
  const database = new URL(process.env.GUGU_INTEGRATION_DATABASE_URL ?? '')
  const endpoint = new URL(api)
  if (database.hostname !== '127.0.0.1' || endpoint.hostname !== '127.0.0.1' || Number(endpoint.port) !== Number(database.port) - 1) {
    throw new Error('The Data API and database must use the same owned loopback fixture')
  }
  db = new pg.Client({ connectionString: database.href })
  await db.connect()
})

afterAll(async () => { await db?.end() })

// The deployed path: the edge handler, rpcPost and supabase-js through the fixture's Data API, as service_role.
// These rows are committed (PostgREST is another connection) and removed afterwards.
describe('group webhooks: the edge handler through the Data API (#420)', () => {
  it('posts native and Slack payloads, refuses a disabled URL, and the anon key cannot call the RPC', async () => {
    expect(Boolean(serviceKey && anonKey)).toBe(true)
    const owner = randomUUID(), group = randomUUID()
    try {
      await db.query("INSERT INTO identity.users(id,type,display_name) VALUES($1,'human','群主')", [owner])
      await db.query("INSERT INTO chat.chats(id,kind,name,creator_user_id) VALUES($1,'group','告警群',$2)", [group, owner])
      await db.query("INSERT INTO chat.chat_members(chat_id,user_id,role) VALUES($1,$2,'owner')", [group, owner])
      await db.query('BEGIN')
      await db.query("SELECT set_config('request.jwt.claims',$1,true), set_config('role','authenticated',true)", [JSON.stringify({ sub: owner, role: 'authenticated' })])
      const hook = (await db.query("SELECT * FROM chat.group_webhook_create($1,$2,'{}',$3)", [group, 'CI', owner])).rows[0] as { id: string; token: string }
      await db.query('COMMIT')

      const service = createClient(api, serviceKey, { db: { schema: 'chat' }, auth: { persistSession: false, autoRefreshToken: false } })
      const post = rpcPost((fn, args) => service.rpc(fn, args))
      const call = (path: string, init: RequestInit) =>
        handleWebhookRequest(new Request(`${api}/functions/v1/group-webhook/${hook.token}${path}`, { method: 'POST', ...init }), post)

      const mentioning = await call('', { body: JSON.stringify({ text: 'x', mentions: ['123456'] }), headers: { 'content-type': 'application/json' } })
      expect([mentioning.status, await mentioning.json()]).toEqual([400, { ok: false, error: 'mentions_not_supported' }])
      const native = await call('', { body: JSON.stringify({ text: '**deploy** ok', idempotency_key: 'run-1' }), headers: { 'content-type': 'application/json' } })
      expect(native.status).toBe(200)
      const sent = await native.json() as { ok: boolean; message_id: string }
      const again = await call('', { body: JSON.stringify({ text: '**deploy** ok', idempotency_key: 'run-1' }), headers: { 'content-type': 'application/json' } })
      expect(await again.json()).toEqual(sent)
      const slack = await call('/slack', { body: new URLSearchParams({ payload: JSON.stringify({ text: '*Grafana* <!here> firing' }) }).toString(),
        headers: { 'content-type': 'application/x-www-form-urlencoded' } })
      expect(slack.status).toBe(200)
      const rows = (await db.query('SELECT content, sender_user_id, via_webhook FROM chat.messages WHERE chat_id=$1 AND content_type=$2 ORDER BY seq', [group, 'text'])).rows
      expect(rows).toEqual([
        { content: '**deploy** ok', sender_user_id: null, via_webhook: hook.id },
        { content: '**Grafana** @here firing', sender_user_id: null, via_webhook: hook.id },
      ])

      await db.query('UPDATE chat.group_webhooks SET disabled_at=now() WHERE id=$1', [hook.id])
      const disabled = await call('', { body: JSON.stringify({ text: 'x' }), headers: { 'content-type': 'application/json' } })
      expect([disabled.status, await disabled.json()]).toEqual([403, { ok: false, error: 'disabled' }])

      const anon = createClient(api, anonKey, { db: { schema: 'chat' }, auth: { persistSession: false, autoRefreshToken: false } })
      const refused = await anon.rpc('webhook_post', { p_token: hook.token, p_idempotency_key: null, p_content: 'x' })
      expect(refused.data).toBeNull()
      expect(refused.error?.code).toBe('42501')
      const viaAnon = await handleWebhookRequest(new Request(`${api}/functions/v1/group-webhook/${hook.token}`, { method: 'POST',
        body: JSON.stringify({ text: 'x' }) }), rpcPost((fn, args) => anon.rpc(fn, args)))
      expect(viaAnon.status).toBe(503)
    } finally {
      await db.query('ROLLBACK').catch(() => {})
      await db.query('RESET ROLE')
      await db.query('DELETE FROM chat.chats WHERE id=$1', [group])
      await db.query('DELETE FROM identity.users WHERE id=$1', [owner])
      await db.query('DELETE FROM chat.account_revision_heads WHERE user_id=$1', [owner])
    }
  })
})
