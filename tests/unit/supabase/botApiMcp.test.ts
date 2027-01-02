// The Bot API's MCP connector: what each tool asks of the Bot API. The database side of those calls is
// tests/integration/service/groupBots.test.ts.
import { afterEach, describe, expect, it, vi } from 'vitest'
import { handleBotApiRequest, type Envelope, type MessageRow } from '../../../supabase/functions/bot-api/handler'
import type { Waits } from '../../../supabase/functions/bot-api/updates'

const TOKEN = '1234567:' + 'Ab3_-'.repeat(7) + 'x'
const URL = `https://project.example/functions/v1/bot-api/bot${TOKEN}/mcp`
const row: MessageRow = {
  update_id: 9001, message_id: 42, date: 1766000000, chat: { id: 216009, kind: 'group', title: 'Bots' },
  from: { id: 108369, type: 'human', name: 'Ann', is_bot: false }, content: '@Helper hi', content_type: 'text',
}

function harness(options: { rows?: MessageRow[]; waiting?: () => boolean; refuse?: Record<string, Envelope>; signal?: Promise<void> } = {}) {
  const calls: Array<{ method: string; args: Record<string, unknown> }> = []
  const call = async (_token: string, method: string, args: Record<string, unknown>): Promise<Envelope> => {
    calls.push({ method, args })
    if (options.refuse?.[method]) return options.refuse[method]
    if (method === '_bot') return { ok: true, result: { user_id: 'bot-user' } }
    if (method === 'getUpdates') return { ok: true, result: args.offset ? [] : options.rows ?? [] }
    return { ok: true, result: { ...row, message_id: 43, content: String(args.text) } }
  }
  let signal = options.signal
  const waits: Waits = async () => ({
    next: (until) => new Promise((resolve) => {
      setTimeout(() => resolve(false), Math.max(0, until - Date.now()))
      // Delivered once, as a real wait hands a signal out.
      void signal?.then(() => { signal = undefined; resolve(true) })
    }),
    close: () => {},
  })
  const post = (body: unknown) => handleBotApiRequest(new Request(URL, { method: 'POST', body: JSON.stringify(body) }), call,
    async () => { throw new Error('no file read') }, () => {}, undefined, waits, async () => options.waiting?.() ?? false,
    async (userId, url) => { calls.push({ method: 'hook', args: { userId, url } }); return { ok: true, result: url ? true : { key: 'k' } } })
  const tool = async (name: string, args: Record<string, unknown> = {}) => {
    const { result } = await (await post({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } })).json()
    return { isError: result.isError === true, text: result.content[0].text as string }
  }
  return { calls, post, tool }
}

afterEach(() => vi.useRealTimers())

describe('bot-api mcp', () => {
  it('initialises, lists its tools and takes a notification without an answer', async () => {
    const { post } = harness()
    const hello = await (await post({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } })).json()
    expect(hello.result.protocolVersion).toBe('2025-03-26')
    const list = await (await post({ jsonrpc: '2.0', id: 2, method: 'tools/list' })).json()
    expect(list.result.tools.map((t: { name: string }) => t.name)).toEqual(['next_event', 'reply', 'skip', 'wake', 'webhook_key', 'set_webhook'])
    expect((await post({ jsonrpc: '2.0', method: 'notifications/initialized' })).status).toBe(202)
  })

  it('refuses a token the database refuses', async () => {
    const { post } = harness({ refuse: { _bot: { ok: false, error_code: 401, description: 'Unauthorized' } } })
    expect((await post({ jsonrpc: '2.0', id: 1, method: 'tools/list' })).status).toBe(401)
  })

  it('reads the oldest message without confirming it', async () => {
    const { calls, tool } = harness({ rows: [row] })
    expect(JSON.parse((await tool('next_event')).text).event).toMatchObject(
      { update_id: 9001, chat_id: 216009, message_id: 42, group: 'Bots', from: 'Ann', text: '@Helper hi' })
    const read = calls.find((c) => c.method === 'getUpdates')!
    expect(read.args).toMatchObject({ limit: '1', seconds: 1 })
    expect(read.args.offset).toBeUndefined()
  })

  it('confirms a message only after its reply was sent', async () => {
    const sent = harness()
    await sent.tool('reply', { update_id: 9001, chat_id: 216009, message_id: 42, text: 'hello' })
    expect(sent.calls.map((c) => c.method)).toEqual(['_bot', 'sendMessage', 'getUpdates'])
    expect(sent.calls[1].args).toMatchObject({ chat_id: '216009', reply_to_message_id: '42', text: 'hello' })
    expect(sent.calls[2].args).toMatchObject({ offset: '9002' })

    const refused = harness({ refuse: { sendMessage: { ok: false, error_code: 403, description: 'Forbidden: no' } } })
    expect(await refused.tool('reply', { update_id: 9001, chat_id: 1, message_id: 2, text: 'x' })).toEqual({ isError: true, text: 'Forbidden: no' })
    expect(refused.calls.map((c) => c.method)).toEqual(['_bot', 'sendMessage'])
  })

  it('takes the short-poll limit as a confirmation', async () => {
    const { tool } = harness({ refuse: { getUpdates: { ok: false, error_code: 429, description: 'Too Many Requests: retry after 9' } } })
    expect((await tool('skip', { update_id: 9001 })).isError).toBe(false)
  })

  it('asks for the hook as the bot the token is', async () => {
    const { calls, tool } = harness()
    expect(JSON.parse((await tool('webhook_key')).text)).toEqual({ key: 'k' })
    await tool('set_webhook', { url: 'https://api2.cursor.sh/automations/webhook/x' })
    expect(calls.filter((c) => c.method === 'hook').map((c) => c.args)).toEqual(
      [{ userId: 'bot-user', url: undefined }, { userId: 'bot-user', url: 'https://api2.cursor.sh/automations/webhook/x' }])
  })

  it('wakes once for waiting messages, and again after five minutes or once they were emptied', async () => {
    vi.useFakeTimers({ now: 1_000_000_000 })
    let waiting = true
    const { tool } = harness({ waiting: () => waiting })
    const wake = async (args: Record<string, unknown> = {}) => {
      const answer = tool('wake', args)
      await vi.advanceTimersByTimeAsync(50_000)
      return JSON.parse((await answer).text)
    }
    const first = await wake()
    expect(first).toEqual({ wake: true, woke_at: 1_000_000 })
    expect(await wake({ woke_at: first.woke_at })).toEqual({ wake: false, woke_at: first.woke_at })
    expect((await wake({ woke_at: Math.floor(Date.now() / 1000) - 301 })).wake).toBe(true)
    waiting = false
    expect(await wake({ woke_at: Math.floor(Date.now() / 1000) })).toEqual({ wake: false })
  })

  // chat.bot_api_pending computes at most once in five seconds a bot and answers with that in between.
  const stored = (there: () => boolean) => {
    let at = -Infinity, answer = false
    return () => {
      if (Date.now() - at >= 5_000) { at = Date.now(); answer = there() }
      return answer
    }
  }

  it('looks again when the stored pending answer is older than the message', async () => {
    vi.useFakeTimers({ now: 1_000_000_000 })
    // Signalled 7 s into the wait, 1.5 s after an answer of "nothing" was stored.
    let there = false, signal!: () => void, answered: string | undefined
    const { tool } = harness({ waiting: stored(() => there), signal: new Promise<void>((resolve) => { signal = resolve }) })
    void tool('wake').then((answer) => { answered = answer.text })
    await vi.advanceTimersByTimeAsync(7_000)
    there = true
    signal()
    await vi.advanceTimersByTimeAsync(6_000)
    expect(JSON.parse(answered!).wake).toBe(true)

    // Come before the call, so no signal will say so.
    let early = false, second: string | undefined
    const waiting = stored(() => early)
    waiting()
    early = true
    void harness({ waiting }).tool('wake').then((answer) => { second = answer.text })
    await vi.advanceTimersByTimeAsync(6_000)
    expect(JSON.parse(second!).wake).toBe(true)
  })
})
