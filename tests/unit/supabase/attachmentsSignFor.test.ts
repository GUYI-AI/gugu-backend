// attachments `sign-for`: a server holding the service key gets a 60-second download link for one stored object, booked
// to the account it names (chat.file_transfer_download_for). Only the service key opens it; the body is checked before the
// database is asked; the booked row is signed as every download is (signTransferDownload).
import { beforeEach, expect, it, vi } from 'vitest'
const fixture = vi.hoisted(() => ({ handler: null as null | ((request: Request) => Promise<Response>), rpc: vi.fn(), sign: vi.fn() }))
vi.mock('npm:@supabase/supabase-js@2.110.9', () => ({ createClient: () => ({
  rpc: fixture.rpc, storage: { from: (bucket: string) => ({ createSignedUrl: (object: string, seconds: number) => fixture.sign(bucket, object, seconds) }) },
}) }))
vi.mock('npm:ali-oss@6.23.0', () => ({ default: vi.fn() }))
const env: Record<string, string> = { SUPABASE_URL: 'http://kong:8000', SUPABASE_ANON_KEY: 'anon-fixture', SUPABASE_SERVICE_ROLE_KEY: 'service-fixture-only',
  GUGU_PUBLIC_SUPABASE_URL: 'https://public.example' }
vi.stubGlobal('Deno', { env: { get: (key: string) => env[key] }, serve: (handler: typeof fixture.handler) => { fixture.handler = handler } })
await import('../../../supabase/functions/attachments/index')

const ACCOUNT = '11111111-1111-4111-8111-111111111111'
const REQUEST = '22222222-2222-4222-8222-222222222222'
const OBJECT = 'ab/' + 'ab'.repeat(32)
const send = (body: unknown, authorization: string | null = 'Bearer service-fixture-only') => fixture.handler!(new Request('http://isolated/attachments/sign-for', {
  method: 'POST', headers: { 'content-type': 'application/json', ...(authorization === null ? {} : { authorization }) },
  body: typeof body === 'string' ? body : JSON.stringify(body),
}))
const booked = { status: 'ready', bucket_id: 'oss', object_name: OBJECT, download_id: REQUEST, signed_at: '2026-12-19T00:00:00Z',
  expires_at: '2026-12-19T00:01:00Z', size_bytes: 60, content_type: 'video/mp4', storage_id: '33333333-3333-4333-8333-333333333333' }
beforeEach(() => {
  fixture.rpc.mockReset(); fixture.sign.mockReset()
  fixture.rpc.mockImplementation(async (fn: string) => fn === 'file_transfer_download_for' ? { data: booked, error: null }
    : fn === 'file_transfer_settings' ? { data: {}, error: null } : { data: null, error: { message: 'unexpected ' + fn } })
  fixture.sign.mockImplementation(async (bucket: string, object: string) => ({ data: { signedUrl: `http://kong:8000/storage/v1/object/sign/${bucket}/${object}?token=t` }, error: null }))
})

it('is closed to anything but the service key, before the database is asked', async () => {
  const userJwt = 'Bearer ' + ['eyJhbGciOiJIUzI1NiJ9', btoa(JSON.stringify({ sub: ACCOUNT, role: 'authenticated' })), 'sig'].join('.')
  for (const authorization of [userJwt, 'Bearer anon-fixture', null, '', 'Bearer ', 'Bearer service-fixture-onlx', 'Bearer service-fixture-only-longer', 'service-fixture']) {
    const response = await send({ account: ACCOUNT, bucket_id: 'oss', object_name: OBJECT }, authorization)
    expect(response.status, String(authorization)).toBe(401)
    expect(await response.json()).toMatchObject({ error: 'denied' })
  }
  expect(fixture.rpc).not.toHaveBeenCalled()
  expect(fixture.sign).not.toHaveBeenCalled()
})

it('refuses a body that is not exactly {account, bucket_id, object_name, id?} with 400 and asks nothing', async () => {
  const good = { account: ACCOUNT, bucket_id: 'oss', object_name: OBJECT }
  for (const body of ['not json', [], null, 7, {}, { ...good, account: undefined }, { ...good, account: 'someone' }, { ...good, account: 7 },
    { ...good, bucket_id: '' }, { ...good, bucket_id: 'a/b' }, { ...good, bucket_id: 'x'.repeat(101) },
    { ...good, object_name: '' }, { ...good, object_name: 'x'.repeat(1025) }, { ...good, object_name: 5 },
    { ...good, id: 'r-1' }, { ...good, id: 5 }, { ...good, chat_id: 'c1' }, { ...good, as: ACCOUNT }]) {
    const response = await send(body)
    expect(response.status, JSON.stringify(body)).toBe(400)
    expect(await response.json()).toMatchObject({ error: 'invalid' })
  }
  expect(fixture.rpc).not.toHaveBeenCalled()
})

it('books the download for the account once and answers the signed 60-second link', async () => {
  const response = await send({ account: ACCOUNT, bucket_id: 'oss', object_name: OBJECT, id: REQUEST })
  expect(response.status).toBe(200)
  expect(await response.json()).toEqual({ url: `https://public.example/storage/v1/object/sign/attachments/${OBJECT}?token=t`,
    expires_at: '2026-12-19T00:01:00Z', download_id: REQUEST, size_bytes: 60, content_type: 'video/mp4' })
  expect(fixture.rpc.mock.calls.filter(([fn]) => fn === 'file_transfer_download_for')).toEqual([['file_transfer_download_for',
    { p_account: ACCOUNT, p_bucket_id: 'oss', p_object_name: OBJECT, p_id: REQUEST }]])
  expect(fixture.sign).toHaveBeenCalledExactlyOnceWith('attachments', OBJECT, 60)
})

it('names a fresh request id when the caller gives none', async () => {
  expect((await send({ account: ACCOUNT, bucket_id: 'oss', object_name: OBJECT })).status).toBe(200)
  const [[, args]] = fixture.rpc.mock.calls.filter(([fn]) => fn === 'file_transfer_download_for')
  expect(args.p_id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/)
})

it('answers the database refusal as a user download is refused, and signs nothing', async () => {
  for (const [hint, status] of [['file_transfer_account_download_full', 429], ['file_transfer_not_found', 404], ['file_transfer_denied', 403],
    ['file_transfer_expired', 410]] as const) {
    fixture.rpc.mockResolvedValueOnce({ data: null, error: { message: 'refused', hint } })
    const response = await send({ account: ACCOUNT, bucket_id: 'oss', object_name: OBJECT })
    expect(response.status, hint).toBe(status)
    expect(await response.json()).toMatchObject({ error: hint.slice('file_transfer_'.length) })
  }
  expect(fixture.sign).not.toHaveBeenCalled()
})

it('an OSS object is signed through the attachment store with the booked download id, which provider records carry back', async () => {
  const { handleSignFor } = await import('../../../supabase/functions/_shared/file-transfer-core')
  const signs: unknown[] = []
  const rpc = vi.fn(async (fn: string) => fn === 'file_transfer_download_for' ? { data: booked, error: null } : { data: { download_link_bits_per_second: 819200 }, error: null })
  const deps = { serviceRpc: rpc, storageSignedUrl: async () => { throw Error('not a Storage bucket read') },
    objects: { sign: async (...args: unknown[]) => { signs.push(args); return { url: 'https://cdn.example/' + OBJECT + '?auth_key=k' } } } } as never
  expect(await handleSignFor(deps, { account: ACCOUNT, bucket_id: 'oss', object_name: OBJECT, id: REQUEST })).toEqual({
    url: 'https://cdn.example/' + OBJECT + '?auth_key=k', expires_at: booked.expires_at, download_id: REQUEST, size_bytes: 60, content_type: 'video/mp4' })
  expect(signs).toEqual([[OBJECT, new Date(booked.signed_at), { requestId: REQUEST, expiresSeconds: 60, trafficBits: 819200 }]])
})
