import { describe, expect, it, vi } from 'vitest'
import { publishableKey, secretKey } from '../../../supabase/functions/_shared/project-keys'

const from = (vars: Record<string, string>) => (name: string) => vars[name]
const older = { SUPABASE_ANON_KEY: 'anon-jwt', SUPABASE_SERVICE_ROLE_KEY: 'service-jwt' }
const newer = { SUPABASE_PUBLISHABLE_KEYS: '{"default":"sb_publishable_a"}', SUPABASE_SECRET_KEYS: '{"other":"sb_secret_b","default":"sb_secret_a"}' }
const both = (vars: Record<string, string>) => [publishableKey(from(vars)), secretKey(from(vars))]

describe('the project keys a function reads', () => {
  it('are the default new ones, beside the older pair or without it', () => {
    expect(both({ ...older, ...newer })).toEqual(['sb_publishable_a', 'sb_secret_a'])
    expect(both(newer)).toEqual(['sb_publishable_a', 'sb_secret_a'])
  })

  it('are the older pair where the installation has no new ones', () => {
    expect(both(older)).toEqual(['anon-jwt', 'service-jwt'])
    // What self-hosted Supabase's compose file passes when its new keys are left empty.
    const empty = { SUPABASE_PUBLISHABLE_KEYS: '{"default":""}', SUPABASE_SECRET_KEYS: '{"default":""}' }
    expect(both({ ...older, ...empty })).toEqual(['anon-jwt', 'service-jwt'])
    expect(both(empty)).toEqual(['', ''])
  })

  it('are never guessed from a value that is not JSON', () => {
    expect(() => publishableKey(from({ ...older, SUPABASE_PUBLISHABLE_KEYS: 'sb_publishable_a' }))).toThrow(SyntaxError)
  })
})

it('server-info gives a client the publishable key in the field released clients read', async () => {
  let handler: ((request: Request) => Response) | undefined
  vi.stubGlobal('Deno', { env: { get: from({ ...older, ...newer }) }, serve: (serve: typeof handler) => { handler = serve } })
  await import('../../../supabase/functions/server-info/index')
  expect(await handler!(new Request('https://project.example/functions/v1/server-info')).json())
    .toEqual({ service: 'gugu', anonKey: 'sb_publishable_a' })
  vi.unstubAllGlobals()
})
