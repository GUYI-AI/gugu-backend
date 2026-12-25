import { randomUUID } from 'node:crypto'
import { describe, expect, it, vi } from 'vitest'
import { accountDeletionAuth } from '../../../supabase/functions/_shared/account-deletion-auth'

const user = { id: randomUUID(), email: 'person@fixture.invalid' }

describe('official Auth adapter', () => {
  function adapter(responses: { status: number; body?: unknown }[]) {
    const calls: { url: string; init?: RequestInit }[] = []
    const transport = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(url), init }); const next = responses.shift()
      if (!next) throw new Error('network outcome unknown')
      return new Response(next.body === undefined ? null : JSON.stringify(next.body), { status: next.status })
    }) as unknown as typeof fetch
    return { deps: accountDeletionAuth({ url: 'http://auth', anonKey: 'public', serviceKey: 'server', fetch: transport }), calls }
  }
  it('consumes an email OTP then revokes its temporary session, without returning tokens', async () => {
    const f = adapter([{ status: 200, body: { access_token: 'temporary-secret', refresh_token: 'refresh-secret', user } }, { status: 204 }])
    expect(await f.deps.verifyCode(user.email, '123456')).toEqual({ id: user.id, email: user.email })
    expect(JSON.parse(String(f.calls[0].init?.body))).toEqual({ type: 'email', email: user.email, token: '123456' })
    expect(f.calls[1].url).toBe('http://auth/auth/v1/logout?scope=local')
    expect(f.calls[1].init?.headers).toMatchObject({ authorization: 'Bearer temporary-secret' })
  })
  it('requests existing-user OTP only and explicitly hard deletes with server credentials', async () => {
    const f = adapter([{ status: 200 }, { status: 200, body: user }, { status: 200 }, { status: 404 }])
    expect(await f.deps.sendCode(user.email)).toBe(true)
    expect(JSON.parse(String(f.calls[0].init?.body))).toEqual({ email: user.email, create_user: false })
    expect(await f.deps.hardDelete(user.id)).toBe('absent')
    expect(f.calls[2].init?.method).toBe('DELETE')
    expect(JSON.parse(String(f.calls[2].init?.body))).toEqual({ should_soft_delete: false })
    expect(f.calls[2].init?.headers).toMatchObject({ authorization: 'Bearer server', apikey: 'server' })
  })
  it.each([200, 400, 401, 403, 409, 500, 502, 503, 504])('does not treat DELETE HTTP %s plus a present account as a terminated transaction', async status => {
    const f = adapter([{ status: 200, body: user }, { status }, { status: 200, body: user }])
    expect(await f.deps.hardDelete(user.id)).toBe('unknown')
    expect(f.calls.filter(call => call.init?.method === 'DELETE')).toHaveLength(1)
  })
  it('keeps a transport failure unknown', async () => {
    const f = adapter([{ status: 200, body: user }])
    expect(await f.deps.hardDelete(user.id)).toBe('unknown')
  })
})
