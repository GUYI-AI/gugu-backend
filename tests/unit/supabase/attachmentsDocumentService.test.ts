// The document service is used only where the installation names `collab_files`: without it a text document is read from
// its folder row and the file service is never asked.
import { afterAll, expect, it, vi } from 'vitest'
const item = '22222222-2222-4222-8222-222222222222'
const fixture = vi.hoisted(() => ({ handler: null as null | ((request: Request) => Promise<Response>), capabilities: [] as string[],
  served: [] as string[] }))
vi.mock('npm:@supabase/supabase-js@2.110.9', () => ({ createClient: () => ({
  rpc: async (fn: string) => {
    if (fn === 'capabilities') return { data: { release: '20261218000000', capabilities: fixture.capabilities }, error: null, status: 200 }
    if (fn === 'attachments_principal') return { data: '11111111-1111-4111-8111-111111111111', error: null, status: 200 }
    if (fn === 'workspace_get_as') return { data: [{ id: item, kind: 'document', chat_id: 'c1', filename: 'notes.md', content_type: 'text/markdown',
      updated_at: '2026-12-18T01:00:00.000001+00:00', inline_text: '# stored' }], error: null, status: 200 }
    return { data: null, error: { message: `no fake for ${fn}` }, status: 500 }
  },
  storage: { from: () => ({}) },
}) }))
vi.mock('npm:ali-oss@6.23.0', () => ({ default: vi.fn() }))
const env: Record<string, string> = { SUPABASE_URL: 'http://kong:8000', SUPABASE_ANON_KEY: 'anon-fixture', SUPABASE_SERVICE_ROLE_KEY: 'service-fixture-only' }
vi.stubGlobal('Deno', { env: { get: (key: string) => env[key] }, serve: (handler: typeof fixture.handler) => { fixture.handler = handler } })
vi.stubGlobal('fetch', async (input: string) => {
  fixture.served.push(new URL(input).pathname)
  return new URL(input).pathname === `/files/${item}`
    ? Response.json({ text: '# live', updatedAt: '2026-12-18T02:00:00.000001+00:00' }) : new Response('unexpected', { status: 500 })
})
vi.useFakeTimers({ toFake: ['Date'] })
await import('../../../supabase/functions/attachments/index')
afterAll(() => { vi.useRealTimers() })

const resolve = async () => (await fixture.handler!(new Request('http://isolated/attachments/file-resolve', {
  method: 'POST', headers: { authorization: 'Bearer h.' + btoa(JSON.stringify({ role: 'authenticated', sub: 'user-fixture' })).replace(/=+$/, '') + '.s' },
  body: JSON.stringify({ ref: { item_id: item } }),
}))).json()

it('without collab_files: the folder row, no file service request', async () => {
  expect(await resolve()).toMatchObject({ live_document: true, size_bytes: 8, updated_at: '2026-12-18T01:00:00.000001+00:00' })
  expect(fixture.served).toEqual([])
})

it('with collab_files (read again after a minute): the file service answers', async () => {
  fixture.capabilities = ['collab_files']
  vi.setSystemTime(Date.now() + 61_000)
  expect(await resolve()).toMatchObject({ live_document: true, size_bytes: 6, updated_at: '2026-12-18T02:00:00.000001+00:00' })
  expect(fixture.served).toEqual([`/files/${item}`])
})
