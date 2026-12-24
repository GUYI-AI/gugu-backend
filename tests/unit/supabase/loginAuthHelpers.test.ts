import { describe, expect, it, vi } from 'vitest'
import { bearerUser } from '../../../supabase/functions/_shared/bearer-user'
import { magiclinkMinter } from '../../../supabase/functions/_shared/magiclink'

const post = (headers: Record<string, string> = { authorization: 'Bearer user-token' }) =>
  new Request('https://fn.example.invalid/functions/v1/server-login', { method: 'POST', headers, body: '{"email":"someone-else@example.invalid"}' })

describe('bearerUser', () => {
  it('trusts the token only after Auth /user accepts it, and treats an Auth outage as an error', async () => {
    const ok = vi.fn(async () => new Response(JSON.stringify({ id: 'u1', email: 'me@example.invalid' }), { status: 200 }))
    expect(await bearerUser(post(), { url: 'https://auth.example.invalid/', anonKey: 'anon', fetch: ok as typeof fetch }))
      .toEqual({ id: 'u1', email: 'me@example.invalid', accountKind: 'personal' })
    const member = vi.fn(async () => new Response(JSON.stringify({ id: 'm1', email: 'alias@example.invalid', app_metadata: { gugu_account_kind: 'extension_kind' } }), { status: 200 }))
    expect((await bearerUser(post(), { url: 'https://a.invalid', anonKey: 'anon', fetch: member as typeof fetch }))?.accountKind).toBe('extension_kind')
    const [url, init] = (ok.mock.calls as unknown as [string, RequestInit][])[0]
    expect(url).toBe('https://auth.example.invalid/auth/v1/user')
    expect((init.headers as Record<string, string>).authorization).toBe('Bearer user-token')
    const rejected = vi.fn(async () => new Response('{"code":401}', { status: 401 }))
    expect(await bearerUser(post(), { url: 'https://a.invalid', anonKey: 'anon', fetch: rejected as typeof fetch })).toBeNull()
    expect(await bearerUser(post({}), { url: 'https://a.invalid', anonKey: 'anon', fetch: rejected as typeof fetch })).toBeNull()
    expect(rejected).toHaveBeenCalledTimes(1)
    const down = vi.fn(async () => new Response('{}', { status: 502 }))
    await expect(bearerUser(post(), { url: 'https://a.invalid', anonKey: 'anon', fetch: down as typeof fetch })).rejects.toThrow('authentication_unavailable')
  })
})

describe('magiclinkMinter', () => {
  const me = { id: 'u1', email: 'me@example.invalid' }
  const answer = (body: unknown, status = 200) => vi.fn(async () => new Response(JSON.stringify(body), { status }))
  const mint = (fetcher: ReturnType<typeof vi.fn>) => magiclinkMinter({ url: 'https://auth.example.invalid', serviceKey: 'svc', fetch: fetcher as typeof fetch })(me)

  it('asks GoTrue admin for a magiclink of that user and returns only hashed_token', async () => {
    const fetcher = answer({ id: 'u1', hashed_token: 'h', email_otp: '123456', action_link: 'https://x' })
    expect(await mint(fetcher)).toEqual({ tokenHash: 'h', httpStatus: 200 })
    const [url, init] = (fetcher.mock.calls as unknown as [string, RequestInit][])[0]
    expect(url).toBe('https://auth.example.invalid/auth/v1/admin/generate_link')
    expect(JSON.parse(String(init.body))).toEqual({ type: 'magiclink', email: 'me@example.invalid' })
  })

  it('returns nothing when GoTrue refuses, or answers for a different user', async () => {
    expect(await mint(answer({ msg: 'nope' }, 422))).toEqual({ tokenHash: null, httpStatus: 422 })
    expect(await mint(answer({ id: 'someone-else', hashed_token: 'h' }))).toEqual({ tokenHash: null, httpStatus: 200 })
    expect(await mint(answer({ id: 'u1' }))).toEqual({ tokenHash: null, httpStatus: 200 })
    expect(await mint(vi.fn(async () => { throw new Error('network down') }))).toEqual({ tokenHash: null })
  })
})
