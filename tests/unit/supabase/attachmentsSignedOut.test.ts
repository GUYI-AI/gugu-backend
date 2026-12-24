// A request to a user route of the attachments function without a signed-in user's token is refused by the function
// itself: no call reaches PostgREST, so the database logs no permission_denied for chat.attachments_principal.
import { expect, it, vi } from 'vitest'
const fixture = vi.hoisted(() => ({ handler: null as null | ((request: Request) => Promise<Response>), rpc: vi.fn() }))
vi.mock('npm:@supabase/supabase-js@2.110.9', () => ({ createClient: () => ({ rpc: fixture.rpc, storage: { from: () => ({}) } }) }))
vi.mock('npm:ali-oss@6.23.0', () => ({ default: vi.fn() }))
const env: Record<string, string> = { SUPABASE_URL: 'http://kong:8000', SUPABASE_ANON_KEY: 'anon-fixture', SUPABASE_SERVICE_ROLE_KEY: 'service-fixture-only' }
vi.stubGlobal('Deno', { env: { get: (key: string) => env[key] }, serve: (handler: typeof fixture.handler) => { fixture.handler = handler } })
await import('../../../supabase/functions/attachments/index')
const anonKey = 'h.' + btoa(JSON.stringify({ role: 'anon', iss: 'supabase' })).replace(/=+$/, '') + '.s'

it('refuses user routes without a signed-in token with 401 and no RPC call', async () => {
  for (const route of ['commit', 'file-download', 'upload', 'session-urls', 'unknown-route']) {
    for (const headers of [{}, { authorization: 'Bearer ' + anonKey }] as Record<string, string>[]) {
      const response = await fixture.handler!(new Request('http://isolated/attachments/' + route, {
        method: 'POST', headers: { ...headers, 'content-type': 'application/json' }, body: '{}',
      }))
      expect(response.status).toBe(401)
      expect(await response.json()).toMatchObject({ error: 'denied' })
    }
  }
  expect(fixture.rpc).not.toHaveBeenCalled()
})
