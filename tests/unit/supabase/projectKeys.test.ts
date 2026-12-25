import { afterEach, describe, expect, it, vi } from 'vitest'
import { legacyDocumentLinkVia } from '../../../supabase/functions/_shared/document-service'
import { publishableKey, secretKey } from '../../../supabase/functions/_shared/project-keys'

const from = (vars: Record<string, string>) => (name: string) => vars[name]
const older = { SUPABASE_ANON_KEY: 'anon-jwt', SUPABASE_SERVICE_ROLE_KEY: 'service-jwt' }
const newer = { SUPABASE_PUBLISHABLE_KEYS: '{"default":"sb_publishable_a"}', SUPABASE_SECRET_KEYS: '{"other":"sb_secret_b","default":"sb_secret_a"}' }
const hosted = { DENO_DEPLOYMENT_ID: 'ref_function_1' }
// A tool's built-in values, the same on every machine.
const DEFAULT_SECRET = 'built-in-secret'
const cli = { SUPABASE_PUBLISHABLE_KEYS: '{"default":"built-in-publishable"}',
  SUPABASE_SECRET_KEYS: JSON.stringify({ default: DEFAULT_SECRET }) }
const both = (vars: Record<string, string>) => [publishableKey(from(vars)), secretKey(from(vars))]
afterEach(() => { vi.unstubAllGlobals(); vi.resetModules() })

describe('the project keys a function reads', () => {
  it('are the default new ones in a hosted project, whose older variables keep dead values', () => {
    expect(both({ ...hosted, ...older, ...newer })).toEqual(['sb_publishable_a', 'sb_secret_a'])
    expect(both({ ...hosted, ...newer })).toEqual(['sb_publishable_a', 'sb_secret_a'])
  })

  it('are the older pair in a hosted project that has no new ones', () => {
    expect(both({ ...hosted, ...older })).toEqual(['anon-jwt', 'service-jwt'])
    expect(both({ ...hosted, ...older, SUPABASE_PUBLISHABLE_KEYS: '{}', SUPABASE_SECRET_KEYS: '{}' })).toEqual(['anon-jwt', 'service-jwt'])
  })

  it('are the older pair everywhere else, whatever the new variables hold', () => {
    const empty = { SUPABASE_PUBLISHABLE_KEYS: '{"default":""}', SUPABASE_SECRET_KEYS: '{"default":""}' }
    for (const vars of [{}, empty, cli, newer]) expect(both({ ...older, ...vars })).toEqual(['anon-jwt', 'service-jwt'])
    expect(both(cli)).toEqual(['', ''])
  })
})

const serverInfo = async (vars: Record<string, string>) => {
  let handler: ((request: Request) => Response) | undefined
  vi.stubGlobal('Deno', { env: { get: from(vars) }, serve: (serve: typeof handler) => { handler = serve } })
  await import('../../../supabase/functions/server-info/index')
  return await handler!(new Request('https://project.example/functions/v1/server-info')).json()
}
it('server-info gives a client the hosted project\'s publishable key in the field released clients read', async () => {
  expect(await serverInfo({ ...hosted, ...older, ...newer })).toEqual({ service: 'gugu', anonKey: 'sb_publishable_a' })
})
it('server-info gives no built-in key', async () => {
  expect(await serverInfo({ ...older, ...cli })).toEqual({ service: 'gugu', anonKey: 'anon-jwt' })
})

// Whoever knows a key the link's signature derives from can sign a link to any document.
it.each([['beside the older pair', { ...older, ...cli }], ['in a hosted project', { ...hosted, ...older, ...cli }],
  ['as the older key', { ...older, SUPABASE_SERVICE_ROLE_KEY: DEFAULT_SECRET }]])('a document link is not signed with a built-in key %s', async (_, vars) => {
  const env = (name: string) => ({ SUPABASE_URL: 'https://project.example', ...vars } as Record<string, string>)[name] ?? ''
  const link = await legacyDocumentLinkVia(env, async () => ({ data: 'made-by-this-installation', error: null }))('item', 'sha')
  const [payload, mac] = new URL(link.url).searchParams.get('t')!.split('.') as [string, string]
  const bytes = (text: string) => new TextEncoder().encode(text)
  const unbase64url = (text: string) => Uint8Array.from(atob(text.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0))
  const hmac = { name: 'HMAC', hash: 'SHA-256', length: 256 }
  const verifies = (key: CryptoKey) => crypto.subtle.verify('HMAC', key, unbase64url(mac), bytes(payload))
  const derived = async (secret: string) => crypto.subtle.deriveKey({ name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(), info: bytes('gugu legacy document lease v1') },
    await crypto.subtle.importKey('raw', bytes(secret), 'HKDF', false, ['deriveKey']), hmac, false, ['verify'])
  const raw = (secret: string) => crypto.subtle.importKey('raw', bytes(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['verify'])
  expect(await verifies(await raw('made-by-this-installation'))).toBe(true)
  expect(await verifies(await derived(DEFAULT_SECRET))).toBe(false)
  expect(await verifies(await raw(DEFAULT_SECRET))).toBe(false)
})
