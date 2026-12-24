// #420 group-webhook HTTP contract: routes, request checks before the database, and the
// status of every chat.webhook_post outcome. The database side is tests/integration/service/groupWebhooks420.test.ts.
import { describe, expect, it } from 'vitest'
import {
  handleWebhookRequest,
  MAX_BODY_BYTES,
  rpcPost,
  type PostInput,
  type PostResult,
} from '../../../supabase/functions/group-webhook/handler'

const TOKEN = 'ggwh_' + 'Ab3'.repeat(13) + 'x'
const BASE = `https://project.example/functions/v1/group-webhook/${TOKEN}`

function harness(result: PostResult | Error = { ok: true, message_id: 'message-1' }) {
  const calls: PostInput[] = []
  const logs: Array<Record<string, string | number>> = []
  const post = async (input: PostInput) => {
    calls.push(input)
    if (result instanceof Error) throw result
    return result
  }
  const send = async (init: RequestInit & { url?: string } = {}) => {
    const response = await handleWebhookRequest(new Request(init.url ?? BASE, { method: 'POST', ...init }), post, (e) => logs.push(e))
    return { status: response.status, headers: response.headers, body: await response.json() as Record<string, unknown> }
  }
  return { calls, logs, send }
}
const json = (body: unknown, headers: Record<string, string> = {}) =>
  ({ body: JSON.stringify(body), headers: { 'content-type': 'application/json', ...headers } })

describe('native route', () => {
  it('posts text with an idempotency key; content is an alias of text', async () => {
    const h = harness()
    const sent = await h.send(json({ text: '**deploy** ok' }, { 'idempotency-key': ' deploy-42 ' }))
    expect(sent).toMatchObject({ status: 200, body: { ok: true, message_id: 'message-1' } })
    expect(h.calls).toEqual([{ token: TOKEN, content: '**deploy** ok', idempotencyKey: 'deploy-42' }])
    await h.send({ ...json({ content: 'second', idempotency_key: 'k2' }), url: `https://h.example/group-webhook/${TOKEN}` })
    expect(h.calls[1]).toEqual({ token: TOKEN, content: 'second', idempotencyKey: 'k2' })
  })

  it('refuses a body that carries mentions, whatever its value: targets are set on the webhook (#1529)', async () => {
    const h = harness()
    for (const mentions of [[123456], ['user:6f1a3c2e-0000-4000-8000-00000000000a'], [], null, '123']) {
      expect(await h.send(json({ text: 'x', mentions })), JSON.stringify(mentions))
        .toMatchObject({ status: 400, body: { ok: false, error: 'mentions_not_supported' } })
    }
    expect(h.calls).toEqual([])
  })

  it('refuses before the database: path, method, size, shape and keys', async () => {
    const h = harness()
    const cases: Array<[RequestInit & { url?: string }, number, string]> = [
      [{ ...json({ text: 'x' }), url: BASE.replace(TOKEN, 'ggwh_short') }, 404, 'not_found'],
      [{ ...json({ text: 'x' }), url: BASE + '/teams' }, 404, 'not_found'],
      [{ ...json({ text: 'x' }), url: 'https://h.example/functions/v1/group-webhook' }, 404, 'not_found'],
      [{ method: 'GET' }, 405, 'method_not_allowed'],
      [json({ text: 'x'.repeat(4001) }), 413, 'too_large'],
      [json({ text: 'y'.repeat(MAX_BODY_BYTES) }), 413, 'too_large'],
      [{ body: 'not json' }, 400, 'invalid_payload'],
      [json(['text']), 400, 'invalid_payload'],
      [json({ text: ' \n\t ' }), 400, 'invalid_payload'],
      [json({ text: 'a\u0000b' }), 400, 'invalid_payload'],
      [json({ text: 42 }), 400, 'invalid_payload'],
      [{ body: new Uint8Array([0x7b, 0xff, 0x7d]) }, 400, 'invalid_payload'],
      [json({ text: 'x', idempotency_key: 'a' }, { 'idempotency-key': 'b' }), 400, 'invalid_payload'],
      [json({ text: 'x', idempotency_key: 'k'.repeat(129) }), 400, 'invalid_payload'],
      [json({ text: 'x', idempotency_key: 'tab\there' }), 400, 'invalid_payload'],
    ]
    for (const [init, status, error] of cases) {
      expect(await h.send(init), JSON.stringify(init.body ?? init.method)?.slice(0, 60)).toMatchObject({ status, body: { ok: false, error } })
    }
    expect(h.calls).toEqual([])
  })

  it('stops reading a body without a length once it passes the limit', async () => {
    const h = harness()
    let pulled = 0
    const body = new ReadableStream<Uint8Array>({
      pull(controller) { pulled += 1; controller.enqueue(new Uint8Array(4096).fill(0x61)); if (pulled > 50) controller.close() },
    })
    const sent = await h.send({ body, duplex: 'half' } as RequestInit)
    expect(sent).toMatchObject({ status: 413, body: { error: 'too_large' } })
    expect(pulled).toBeLessThan(10)
    expect(h.calls).toEqual([])
  })
})

describe('slack route', () => {
  it('rejects an explicit mentions field in Slack JSON and form payloads before posting', async () => {
    const h = harness()
    const payload = { text: 'Deploy', mentions: [] }
    const form = new URLSearchParams({ payload: JSON.stringify(payload) })
    for (const init of [json(payload), { body: form }]) {
      expect(await h.send({ ...init, url: BASE + '/slack' })).toMatchObject({ status: 400, body: { error: 'mentions_not_supported' } })
    }
    expect(h.calls).toEqual([])
  })

  it('takes JSON or a payload= form, converts it, never mentions anyone', async () => {
    const h = harness()
    const payload = { text: '*Deploy* <!channel> <https://ci.example/1|run>', attachments: [{ title: 'api', text: 'ok' }] }
    expect((await h.send({ ...json(payload, { 'idempotency-key': 'run-1' }), url: BASE + '/slack' })).status).toBe(200)
    const form = new URLSearchParams({ payload: JSON.stringify(payload) }).toString()
    expect((await h.send({ url: BASE + '/slack', body: form,
      headers: { 'content-type': 'application/x-www-form-urlencoded' } })).status).toBe(200)
    const expected = '**Deploy** @channel [run](https://ci.example/1)\n\n## api\n\nok'
    expect(h.calls).toEqual([
      { token: TOKEN, content: expected, idempotencyKey: 'run-1' },
      { token: TOKEN, content: expected, idempotencyKey: null },
    ])
  })

  it('shortens a conversion longer than the limit; an empty or malformed payload is invalid', async () => {
    const h = harness()
    expect((await h.send({ ...json({ text: 'z'.repeat(5000) }), url: BASE + '/slack' })).status).toBe(200)
    expect([...h.calls[0].content]).toHaveLength(4000)
    expect(h.calls[0].content.endsWith('z…')).toBe(true)
    for (const init of [json({ text: '' }), json({ text: 'a \u00000\u0000 `b`' }), json({ blocks: [{ type: 'divider' }].slice(1) }), { body: 'payload=%7B' ,
      headers: { 'content-type': 'application/x-www-form-urlencoded' } }, { body: 'text=hi', headers: { 'content-type': 'application/x-www-form-urlencoded' } }]) {
      expect(await h.send({ ...init, url: BASE + '/slack' })).toMatchObject({ status: 400, body: { error: 'invalid_payload' } })
    }
    expect(h.calls).toHaveLength(1)
  })
})

describe('outcomes of chat.webhook_post', () => {
  it.each([
    ['not_found', 404], ['disabled', 403], ['group_unavailable', 410], ['invalid_payload', 400], ['too_large', 413],
    ['idempotency_conflict', 409], ['targets_left_group', 409],
  ])('%s → %i', async (error, status) => {
    expect(await harness({ ok: false, error }).send(json({ text: 'x' }))).toMatchObject({ status, body: { ok: false, error } })
  })

  it('rate_limited carries Retry-After; an unknown outcome or a failed call is 503, never a success', async () => {
    const limited = await harness({ ok: false, error: 'rate_limited', retry_after: 17 }).send(json({ text: 'x' }))
    expect(limited).toMatchObject({ status: 429, body: { ok: false, error: 'rate_limited' } })
    expect(limited.headers.get('retry-after')).toBe('17')
    expect(await harness({ ok: false, error: 'something_new' }).send(json({ text: 'x' }))).toMatchObject({ status: 503, body: { error: 'unavailable' } })
    const failed = harness(Object.assign(new Error(`connection to ${TOKEN} refused`), { name: 'rpc_PGRST301' }))
    expect(await failed.send(json({ text: 'x' }))).toMatchObject({ status: 503, body: { ok: false, error: 'unavailable' } })
    expect(failed.logs).toEqual([{ fn: 'group-webhook', route: 'native', outcome: 'unavailable', reason: 'rpc_PGRST301' }])
  })

  it('the token never reaches a log line or a response body', async () => {
    for (const result of [{ ok: true, message_id: 'm' }, { ok: false, error: 'disabled' }] as PostResult[]) {
      const h = harness(result)
      const sent = await h.send(json({ text: 'x' }))
      expect(JSON.stringify(sent.body) + JSON.stringify(h.logs)).not.toContain(TOKEN)
    }
  })

  it('rpcPost names the RPC arguments and keeps only the error code', async () => {
    const seen: unknown[] = []
    const post = rpcPost(async (fn, args) => { seen.push([fn, args]); return { data: { ok: true, message_id: 'm2' }, error: null } })
    expect(await post({ token: TOKEN, idempotencyKey: null, content: 'c' })).toEqual({ ok: true, message_id: 'm2' })
    expect(seen).toEqual([['webhook_post', { p_token: TOKEN, p_idempotency_key: null, p_content: 'c' }]])
    const failing = rpcPost(async () => ({ data: null, error: { code: '42501', message: `denied ${TOKEN}` } as { code: string } }))
    await expect(failing({ token: TOKEN, idempotencyKey: null, content: 'c' })).rejects.toMatchObject({
      name: 'rpc_42501', message: 'webhook_post failed' })
  })

  it.each([['content_rejected', 403], ['group_unavailable', 410]])('tells the sender a content rule refused the post (%s), so it does not retry', async (hint, status) => {
    const post = rpcPost(async () => ({ data: null, error: { code: '42501', hint: hint as string } }))
    const response = await handleWebhookRequest(new Request(BASE, { method: 'POST', body: '{"content":"c"}' }), post, () => {})
    expect([response.status, await response.json()]).toEqual([status, { ok: false, error: hint }])
  })
})
