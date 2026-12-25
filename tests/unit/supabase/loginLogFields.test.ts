import { expect, it, vi } from 'vitest'

const f = vi.hoisted(() => ({ handler: null as unknown as (req: Request) => Promise<Response>, rpc: vi.fn() }))
vi.mock('npm:@supabase/supabase-js@2.110.9', () => ({ createClient: () => ({ rpc: f.rpc, auth: { admin: { getUserById: async () => ({ data: { user: { email: 'private-buyer@example.invalid' } }, error: null }), generateLink: async () => ({ data: { properties: { hashed_token: 'fixture-secret-keep-out' } }, error: null }) } } }) }))
vi.stubGlobal('Deno', { env: { get: (key: string) => (key === 'SUPABASE_URL' ? 'https://auth.example.invalid' : undefined) }, serve: (handler: typeof f.handler) => { f.handler = handler } })
await import('../../../supabase/functions/server-login/index.ts')

it('records login stage with the hostname but without the pairing code', async () => {
  f.rpc.mockResolvedValue({ data: new Date(Date.now() + 60_000).toISOString(), error: null })
  const logged = vi.spyOn(console, 'log').mockImplementation(() => {})
  try {
    const response = await f.handler(new Request('https://example.invalid/server-login/start', {
      method: 'POST', body: JSON.stringify({ machine: { hostname: 'synthetic-private-host' } }),
    }))
    expect(response.status).toBe(200)
    expect(await response.json()).toHaveProperty('user_code')
    expect(JSON.parse(logged.mock.calls[0][0])).toEqual({ fn: 'server-login', stage: 'start', hostname: 'synthetic-private-host' })
  } finally { logged.mockRestore() }
})

it('retains the verified user identifier and database error code without credentials or error text', async () => {
  const userId = '10000000-0000-4000-8000-000000000001'
  f.rpc
    .mockResolvedValueOnce({ data: [{ result: 'approved', user_id: userId }], error: null })
    .mockResolvedValueOnce({ data: null, error: { code: '23505', message: 'synthetic-provider-private-text' } })
  const log = vi.spyOn(console, 'log').mockImplementation(() => {})
  // The approved poll mints through Auth's admin generate_link endpoint (_shared/magiclink.ts).
  const fetched = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify({ id: userId, hashed_token: 'fixture-secret-keep-out' })))
  const request = () => new Request('https://example.invalid/server-login/poll', {
    method: 'POST', body: JSON.stringify({ device_code: 'fixture-device-code-not-logged' }),
  })
  try {
    expect((await f.handler(request())).status).toBe(200)
    expect((await f.handler(request())).status).toBe(500)
    expect(log.mock.calls.map(args => JSON.parse(args[0]))).toEqual([
      { fn: 'server-login', stage: 'approved', user_id: userId },
      { fn: 'server-login', stage: 'poll_error', db_code: '23505' },
    ])
  } finally { log.mockRestore(); fetched.mockRestore() }
})


it.each([
  ['POST', '/edge/server-login/start/', 'start', 200, 'LoginFixtureError', 'LoginFixtureError'],
  ['GET', '/edge/server-login/start/', 'page', 200, 'https://example.invalid/fixture-private', 'unknown'],
])('logs only the matched route and safe exception name for %s %s', async (method, path, route, status, name, errorType) => {
  f.rpc.mockRejectedValueOnce(Object.assign(new Error('synthetic signed link https://example.invalid/file?signature=fixture-only'), { name }))
  const log = vi.spyOn(console, 'log').mockImplementation(() => {})
  try {
    const request = new Request('https://example.invalid' + path + '?code=TEST-ONLY&secret=fixture-query', { method })
    expect((await f.handler(request)).status).toBe(status)
    expect(f.rpc).toHaveBeenLastCalledWith(method === 'POST' ? 'server_login_start' : 'server_login_view', expect.any(Object))
    expect(log.mock.calls.map(args => JSON.parse(args[0]))).toEqual([{
      fn: 'server-login', stage: 'unhandled', route, error_type: errorType,
    }])
  } finally { log.mockRestore() }
})

it.each([['en-US,en;q=0.9', 'Enter the code from the terminal'], ['zh-CN,zh;q=0.9', '输入终端里的短码']])('answers %s in its language', async (language, heading) => {
  const response = await f.handler(new Request('https://example.invalid/server-login', { headers: { 'accept-language': language } }))
  expect(await response.text()).toContain(heading)
})
