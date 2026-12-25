import { beforeEach, expect, it, vi } from 'vitest'
const fixture = vi.hoisted(() => ({ handler: null as null | ((request: Request) => Promise<Response>), rpc: vi.fn(), remove: vi.fn() }))
vi.mock('npm:@supabase/supabase-js@2.110.9', () => ({ createClient: () => ({
  rpc: fixture.rpc, storage: { from: () => ({ remove: fixture.remove }) },
}) }))
vi.mock('npm:ali-oss@6.23.0', () => ({ default: vi.fn() }))
const env: Record<string, string> = { SUPABASE_URL: 'http://kong:8000', SUPABASE_ANON_KEY: 'anon-fixture', SUPABASE_SERVICE_ROLE_KEY: 'service-fixture-only' }
vi.stubGlobal('Deno', { env: { get: (key: string) => env[key] }, serve: (handler: typeof fixture.handler) => { fixture.handler = handler } })
await import('../../../supabase/functions/attachments/index')
const request = (route: string, body: unknown, token = 'service-fixture-only') => new Request('http://isolated/attachments/' + route, {
  method: 'POST', headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' }, body: JSON.stringify(body),
})
beforeEach(() => { fixture.rpc.mockReset(); fixture.remove.mockReset() })
it('restricts GC configuration, status and the cleanup dry run to the service capability', async () => {
  for (const route of ['gc-configure', 'gc-status', 'gc-audit', 'gc-reclaim']) expect((await fixture.handler!(request(route, {}, 'ordinary-user'))).status).toBe(401)
  expect(fixture.rpc).not.toHaveBeenCalled()
})
it('takes the GC address from the server and no key or address from the request', async () => {
  fixture.rpc.mockResolvedValue({ data: { configured: true, enabled: false, batch_limit: 5, concurrency: 1, inflight: 0 }, error: null })
  const response = await fixture.handler!(request('gc-configure', { enabled: false, batch_limit: 5, endpoint: 'https://attacker.invalid', p_key: 'attacker' }))
  expect(response.status).toBe(200)
  expect(fixture.rpc).toHaveBeenCalledExactlyOnceWith('configure_file_blob_gc', {
    p_endpoint: 'http://kong:8000/functions/v1/attachments/gc', p_key: '', p_enabled: false, p_batch_limit: 5,
  })
  expect(await response.text()).not.toContain('service-fixture-only')
})
it('runs for the key in the database, and for no API key, and never says it', async () => {
  const said: string[] = [], logged = vi.spyOn(console, 'log').mockImplementation((...line) => { said.push(line.join(' ')) })
  const stored = { data: 'database-fixture-key' as string | null, error: null as null | { message: string } }
  fixture.rpc.mockImplementation(async (fn: string) => fn === 'file_blob_gc_key' ? stored
    : { data: { acquired: false, batch_limit: 5, concurrency: 1 }, error: null })
  const answers = [await fixture.handler!(request('gc', {}, 'database-fixture-key'))]
  expect(answers[0]!.status).toBe(200)
  fixture.rpc.mockClear()
  for (const token of ['service-fixture-only', 'anon-fixture', '']) {
    answers.push(await fixture.handler!(request('gc', {}, token)))
    expect(answers.at(-1)!.status).toBe(401)
  }
  for (const answer of answers) said.push(await answer.text())
  expect(said.join('\n')).not.toContain('database-fixture-key')
  logged.mockRestore()
  stored.data = null
  for (const token of ['null', '']) expect((await fixture.handler!(request('gc', {}, token))).status).toBe(401)
  stored.error = { message: 'unavailable' }
  expect((await fixture.handler!(request('gc', {}, 'service-fixture-only'))).status).toBe(500)
  expect(fixture.rpc.mock.calls.filter(([fn]) => fn !== 'file_blob_gc_key')).toEqual([])
})
it('cannot delete staging or claim objects while disabled, regardless of HTTP body limit', async () => {
  fixture.rpc.mockImplementation(async (fn: string) => fn === 'file_blob_gc_key' ? { data: 'database-fixture-key', error: null }
    : { data: { acquired: false, batch_limit: 5, concurrency: 1 }, error: null })
  const response = await fixture.handler!(request('gc', { limit: 500 }, 'database-fixture-key'))
  expect(response.status).toBe(200)
  expect(await response.json()).toEqual({ claimed: 0, deleted: 0, failed: 0, staging_deleted: 0 })
  expect(fixture.rpc.mock.calls).toEqual([['file_blob_gc_key', {}], ['file_blob_gc_run_begin', {}]])
  expect(fixture.remove).not.toHaveBeenCalled()
})
it('reclaims through the one service RPC, POST only, and passes its answer through', async () => {
  const answer = { reclaimed: true, expired_seconds: 3300, gc: { configured: true, enabled: false, batch_limit: 50, concurrency: 1, inflight: 0 } }
  fixture.rpc.mockResolvedValue({ data: answer, error: null })
  const response = await fixture.handler!(request('gc-reclaim', { min_expired_seconds: 0 }))
  expect(response.status).toBe(200)
  expect(await response.json()).toEqual(answer)
  expect(fixture.rpc).toHaveBeenCalledExactlyOnceWith('file_blob_gc_run_reclaim', {})
  fixture.rpc.mockClear()
  const get = await fixture.handler!(new Request('http://isolated/attachments/gc-reclaim', { headers: { authorization: 'Bearer service-fixture-only' } }))
  expect(get.status).toBe(405)
  expect(fixture.rpc).not.toHaveBeenCalled()
})
it('reports a failed reclaim instead of an empty success', async () => {
  fixture.rpc.mockResolvedValue({ data: null, error: { message: 'unavailable' } })
  expect((await fixture.handler!(request('gc-reclaim', {}))).status).toBe(500)
})
