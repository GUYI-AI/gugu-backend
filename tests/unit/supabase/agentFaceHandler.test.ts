import { afterAll, beforeEach, expect, it, vi } from 'vitest'
import { logDbCode } from '../../../supabase/functions/_shared/log-db-code.ts'

const f = vi.hoisted(() => ({
  handler: null as unknown as (request: Request) => Promise<Response>,
  read: vi.fn(),
  render: vi.fn(),
}))
vi.mock('npm:@supabase/supabase-js@2.110.9', () => ({
  createClient: () => ({ from: () => ({ select: () => ({ eq: (_key: string, id: string) => ({ maybeSingle: () => f.read(id) }) }) }) }),
}))
vi.mock('../../../supabase/functions/face/resvg/index.mjs', () => ({
  initWasm: async () => {},
  Resvg: class { render() { return f.render() } },
}))
vi.mock('../../../supabase/functions/face/resvg/wasm.ts', () => ({ RESVG_WASM_BASE64: '' }))
vi.mock('../../../supabase/functions/_shared/log-db-code.ts', async (importOriginal) => {
  const module = await importOriginal<typeof import('../../../supabase/functions/_shared/log-db-code.ts')>()
  return { logDbCode: vi.fn(module.logDbCode) }
})
vi.stubGlobal('Deno', { env: { get: (name: string) => name.endsWith('_KEYS') ? undefined : 'fixture-only' }, serve: (handler: typeof f.handler) => { f.handler = handler } })
await import('../../../supabase/functions/face/index.ts')
beforeEach(() => {
  f.read.mockReset()
  f.render.mockReset()
  vi.mocked(logDbCode).mockClear()
})
afterAll(() => vi.unstubAllGlobals())

const agent = '10000000-0000-4000-8000-000000000001'
const base = new URL(`https://example.invalid/face/${agent}.png?secret=fixture-query`)
const raw = 'fixture private user and signature https://example.invalid/asset?signature=not-a-real-signature'

async function expectNoStoreError(response: Response) {
  expect(response.status).toBe(500)
  expect(response.headers.get('Cache-Control')).toBe('no-store')
  expect(await response.text()).toBe('')
}

it('logs only the database adapter SQLSTATE, projected exactly once at the face HTTP entry', async () => {
  f.read.mockResolvedValueOnce({ data: null, error: { code: '23505', message: raw, details: 'fixture private row' } })
  const log = vi.spyOn(console, 'error').mockImplementation(() => {})
  try {
    await expectNoStoreError(await f.handler(new Request(base, { headers: { Authorization: 'Bearer fixture-header' } })))
    expect(f.read).toHaveBeenLastCalledWith(agent)
    expect(f.render).not.toHaveBeenCalled()
    expect(log.mock.calls).toEqual([['[face] render failed', { db_code: '23505' }]])
    expect(logDbCode).toHaveBeenCalledTimes(1)
  } finally { log.mockRestore() }
})

it('keeps the face HTTP response non-cacheable on image generation failure without logging renderer text or a claimed SQLSTATE', async () => {
  f.read.mockResolvedValue({ data: { type: 'agent', avatar: null }, error: null })
  const redirect = await f.handler(new Request(base))
  expect(redirect.status).toBe(302)
  f.render.mockImplementationOnce(() => { throw Object.assign(new Error(raw), { dbCode: '23505' }) })
  const log = vi.spyOn(console, 'error').mockImplementation(() => {})
  try {
    await expectNoStoreError(await f.handler(new Request(new URL(redirect.headers.get('Location')!, base))))
    expect(f.render).toHaveBeenCalledOnce()
    expect(log.mock.calls).toEqual([['[face] render failed', {}]])
  } finally { log.mockRestore() }
})
