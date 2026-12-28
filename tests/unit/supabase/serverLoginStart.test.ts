import { beforeEach, expect, it, vi } from 'vitest'

const f = vi.hoisted(() => ({ handler: null as unknown as (req: Request) => Promise<Response>, rpc: vi.fn(), env: {} as Record<string, string> }))
vi.mock('npm:@supabase/supabase-js@2.110.9', () => ({ createClient: () => ({ rpc: f.rpc }) }))
vi.stubGlobal('Deno', { env: { get: (key: string) => f.env[key] }, serve: (handler: typeof f.handler) => { f.handler = handler } })
await import('../../../supabase/functions/server-login/index.ts')

beforeEach(() => {
  f.env = { SUPABASE_URL: 'https://auth.example.invalid' }
  f.rpc.mockReset()
  vi.spyOn(console, 'log').mockImplementation(() => {})
})

const start = (forwardedFor?: string) => f.handler(new Request('https://example.invalid/server-login/start', {
  method: 'POST', body: '{}', headers: forwardedFor ? { 'x-forwarded-for': forwardedFor, 'x-real-ip': '192.0.2.99' } : {},
}))

it.each([
  [undefined, '192.0.2.1, 198.51.100.7', '198.51.100.7'],
  ['2', '192.0.2.1, 198.51.100.7, 172.18.0.1', '198.51.100.7'],
  // A client on the same private network keeps its own address.
  ['2', '192.0.2.1, 10.0.0.8, 172.18.0.1', '10.0.0.8'],
  ['2', '172.18.0.1', null],
  ['many', '198.51.100.7', null],
  [undefined, undefined, null],
])('records the source the declared proxies saw (hops %s, chain %s)', async (hops, chain, address) => {
  if (hops) f.env.GUGU_EDGE_PROXY_HOPS = hops
  f.rpc.mockResolvedValue({ data: new Date(Date.now() + 60_000).toISOString(), error: null })
  expect((await start(chain)).status).toBe(200)
  expect(f.rpc).toHaveBeenLastCalledWith('server_login_start', expect.objectContaining({ p_requester_ip: address }))
})

it('answers 429 when the source has asked too often', async () => {
  f.rpc.mockResolvedValue({ data: null, error: { code: 'PT429', message: 'fixture database sentence' } })
  const response = await start()
  expect(response.status).toBe(429)
  expect(response.headers.get('retry-after')).toBe('600')
  expect(await response.json()).toMatchObject({ error: 'rate_limited' })
})

it.each([
  ['start', {}],
  ['poll', { device_code: 'fixture-device-code' }],
])('answers a failed %s with a fixed sentence', async (route, body) => {
  f.rpc.mockResolvedValue({ data: null, error: { code: 'XX000', message: 'fixture database sentence' } })
  const response = await f.handler(new Request('https://example.invalid/server-login/' + route, { method: 'POST', body: JSON.stringify(body) }))
  expect(response.status).toBe(500)
  expect(await response.json()).toEqual({ error: 'server_error', error_description: 'the request could not be completed' })
})
