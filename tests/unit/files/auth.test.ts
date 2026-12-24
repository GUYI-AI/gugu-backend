import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import type net from 'node:net'

import * as jose from 'jose'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import {
  SUBPROTOCOL,
  asAgentFromProtocols,
  bearerFromAuthorization,
  bearerFromProtocols,
  createVerifier,
  offeredProtocols,
} from '../../../services/files/src/auth.mjs'
import { loadConfig } from '../../../services/files/src/config.mjs'
import { colorFor } from '../../../packages/files-core/src/presence.mjs'
import { TokenBucket } from '../../../packages/files-core/src/limits.mjs'

describe('files auth:凭证从哪来', () => {
  it('WebSocket 子协议:必须同时提供 gugu-files.v1 才取 bearer.', () => {
    expect(bearerFromProtocols(offeredProtocols(`${SUBPROTOCOL}, bearer.abc.def.ghi`))).toBe('abc.def.ghi')
    expect(bearerFromProtocols(offeredProtocols('bearer.abc.def.ghi'))).toBeNull()
    expect(bearerFromProtocols(offeredProtocols(SUBPROTOCOL))).toBeNull()
    expect(bearerFromProtocols(offeredProtocols(undefined))).toBeNull()
  })
  it('HTTP:Authorization: Bearer', () => {
    expect(bearerFromAuthorization('Bearer x.y.z')).toBe('x.y.z')
    expect(bearerFromAuthorization('bearer x.y.z')).toBe('x.y.z')
    expect(bearerFromAuthorization('Basic abc')).toBeNull()
    expect(bearerFromAuthorization(undefined)).toBeNull()
  })
  it('presence 颜色按 userId 确定', () => {
    const id = '11111111-2222-4333-8444-555555555555'
    expect(colorFor(id)).toBe(colorFor(id))
    expect(colorFor(id)).toMatch(/^#[0-9a-f]{6}$/)
    expect(colorFor(id)).not.toBe(colorFor('11111111-2222-4333-8444-555555555556'))
  })
})

describe('files auth:验签', () => {
  const sub = '0b7c3f0e-1a2b-4c3d-8e4f-5a6b7c8d9e0f'
  const as = '1c2d3e4f-5a6b-4c7d-8e9f-0a1b2c3d4e5f'
  let server: http.Server
  let jwksUrl: string
  let key: CryptoKey
  let other: CryptoKey
  let jwk: jose.JWK
  const secret = new TextEncoder().encode('hs256-test-secret-hs256-test-secret')
  const foreignSecret = new TextEncoder().encode('not-the-project-secret-not-the-project')
  // The platform's key set as the edge functions hold it (SUPABASE_JWKS): the sign-in key's public half and the oct key.
  const oct = { kty: 'oct', k: jose.base64url.encode(secret) }
  let platform: { keys: jose.JWK[] }
  beforeAll(async () => {
    const pair = await jose.generateKeyPair('ES256', { extractable: true })
    key = pair.privateKey
    other = (await jose.generateKeyPair('ES256')).privateKey
    jwk = { ...(await jose.exportJWK(pair.publicKey)), kid: 'k1', alg: 'ES256', use: 'sig', key_ops: ['verify'], ext: true }
    platform = { keys: [jwk, oct] }
    server = http.createServer((_req, res) => res.end(JSON.stringify({ keys: [jwk] })))
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    jwksUrl = `http://127.0.0.1:${(server.address() as net.AddressInfo).port}/jwks`
  })
  afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())))

  const es = (claims: jose.JWTPayload, signer: CryptoKey = key, exp: string | number = '1h') =>
    new jose.SignJWT(claims).setProtectedHeader({ alg: 'ES256', kid: 'k1' }).setExpirationTime(exp).sign(signer)
  const hs = (claims: jose.JWTPayload, signer: Uint8Array = secret, header: jose.JWTHeaderParameters = { alg: 'HS256' }) =>
    new jose.SignJWT(claims).setProtectedHeader(header).setExpirationTime('1h').sign(signer)

  it('JWKS(ES256):放行已登录用户;别的钥匙、过期、不是 authenticated、sub 不是 uuid 都拒', async () => {
    for (const verify of [createVerifier({ jwks: null, jwksUrl, jwtIssuer: null }), createVerifier({ jwks: platform, jwksUrl: null, jwtIssuer: null })]) {
      await expect(verify(await es({ sub, role: 'authenticated' }))).resolves.toMatchObject({ userId: sub })
      await expect(verify(await es({ sub, role: 'authenticated' }, other))).rejects.toMatchObject({ reason: 'bad-credential', status: 401 })
      await expect(verify(await es({ sub, role: 'authenticated' }, key, Math.floor(Date.now() / 1000) - 60))).rejects.toMatchObject({ reason: 'bad-credential' })
      await expect(verify(await es({ sub, role: 'anon' }))).rejects.toMatchObject({ reason: 'bad-credential' })
      await expect(verify(await es({ sub: 'not-a-uuid', role: 'authenticated' }))).rejects.toMatchObject({ reason: 'bad-credential' })
      await expect(verify(null)).rejects.toMatchObject({ reason: 'bad-credential' })
    }
  })

  it('one key set, one verifier: an ES256 sign-in by its EC key, the HS256 service key by its oct key; no key outside the set', async () => {
    const verify = createVerifier({ jwks: platform, jwksUrl: null, jwtIssuer: null })
    await expect(verify(await es({ sub, role: 'authenticated' }))).resolves.toMatchObject({ userId: sub })
    await expect(verify(await hs({ role: 'service_role', iss: 'supabase' }), as)).resolves.toEqual({ userId: as, exp: expect.any(Number), sessionId: null })
    await expect(verify(await hs({ sub, role: 'authenticated' }))).resolves.toMatchObject({ userId: sub })
    // Signed by keys the set does not hold.
    await expect(verify(await es({ role: 'service_role' }, other), as)).rejects.toMatchObject({ reason: 'bad-credential', status: 401 })
    await expect(verify(await hs({ role: 'service_role' }, foreignSecret), as)).rejects.toMatchObject({ reason: 'bad-credential', status: 401 })
    // A token naming a symmetric key the set does not have.
    await expect(verify(await hs({ role: 'service_role' }, secret, { alg: 'HS256', kid: 'elsewhere' }), as)).rejects.toMatchObject({ reason: 'bad-credential' })
    // The EC public key is never an HMAC key (alg confusion).
    const ecAsHmac = new TextEncoder().encode(JSON.stringify(jwk))
    await expect(verify(await hs({ role: 'service_role' }, ecAsHmac), as)).rejects.toMatchObject({ reason: 'bad-credential' })
  })

  it('a set with no oct key (asymmetric-only project, or a published set) refuses HS256 with no code change', async () => {
    const token = await hs({ role: 'service_role' })
    await expect(createVerifier({ jwks: { keys: [jwk] }, jwksUrl: null, jwtIssuer: null })(token, as)).rejects.toMatchObject({ reason: 'bad-credential' })
    await expect(createVerifier({ jwks: null, jwksUrl, jwtIssuer: null })(token, as)).rejects.toMatchObject({ reason: 'bad-credential' })
  })

  it('exactly one key set', () => {
    expect(() => createVerifier({ jwks: platform, jwksUrl, jwtIssuer: null })).toThrow('exactly one')
    expect(() => createVerifier({ jwks: null, jwksUrl: null, jwtIssuer: null })).toThrow('exactly one')
    expect(() => createVerifier({ jwks: { keys: [] }, jwksUrl: null, jwtIssuer: null })).toThrow('no keys')
  })

  it('the service key reads only as the user a read names, decided as their read; never as a sign-in', async () => {
    const verify = createVerifier({ jwks: platform, jwksUrl: null, jwtIssuer: 'https://devdb.example/auth/v1' })
    for (const service of [await es({ role: 'service_role', iss: 'supabase' }), await hs({ role: 'service_role', iss: 'supabase' })]) {
      await expect(verify(service, as)).resolves.toEqual({ userId: as, exp: expect.any(Number), sessionId: null })
      await expect(verify(service)).rejects.toMatchObject({ reason: 'bad-credential', status: 401 })
    }
    await expect(verify(await es({ role: 'service_role' }, key, Math.floor(Date.now() / 1000) - 60), as)).rejects.toMatchObject({ reason: 'bad-credential' })
    // A sign-in naming someone to read as is still the sign-in's own (authorizeItem decides the agent).
    await expect(verify(await es({ sub, role: 'authenticated', iss: 'https://devdb.example/auth/v1' }), as)).resolves.toMatchObject({ userId: sub })
  })

  it('配了 issuer 就核 iss', async () => {
    const verify = createVerifier({ jwks: null, jwksUrl, jwtIssuer: 'https://devdb.example/auth/v1' })
    await expect(verify(await es({ sub, role: 'authenticated', iss: 'https://devdb.example/auth/v1' }))).resolves.toMatchObject({ userId: sub })
    await expect(verify(await es({ sub, role: 'authenticated', iss: 'https://elsewhere/auth/v1' }))).rejects.toMatchObject({ reason: 'bad-credential' })
  })
})

describe('files config: the key set comes from one place', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'files-config-'))
  const file = (name: string, text: string) => { fs.writeFileSync(path.join(dir, name), text); return path.join(dir, name) }
  const set = { keys: [{ kty: 'oct', k: 'c2VjcmV0' }] }
  const base = { FILES_DB_URL: 'postgresql://nobody@127.0.0.1:1/none' }
  it('FILES_JWKS_FILE (the edge\'s SUPABASE_JWKS) or FILES_JWKS_URL, exactly one', () => {
    expect(loadConfig({ ...base, FILES_JWKS_FILE: file('jwks', JSON.stringify(set)) })).toMatchObject({ jwks: set, jwksUrl: null })
    expect(loadConfig({ ...base, FILES_JWKS_URL: 'http://kong:8000/auth/v1/.well-known/jwks.json' })).toMatchObject({ jwks: null })
    expect(() => loadConfig({ ...base, FILES_JWKS_FILE: file('jwks', JSON.stringify(set)), FILES_JWKS_URL: 'http://x/jwks' })).toThrow('FILES_JWKS_FILE')
    expect(() => loadConfig(base)).toThrow('FILES_JWKS_FILE')
    expect(() => loadConfig({ ...base, FILES_JWKS_FILE: file('empty-set', '{"keys":[]}') })).toThrow('FILES_JWKS_FILE')
  })
})

describe('files limits:令牌桶', () => {
  it('突发用完即拒,按速率回补,不超过突发上限', () => {
    let now = 0
    const b = new TokenBucket({ perSecond: 10, burst: 3 }, () => now)
    expect([b.take(), b.take(), b.take(), b.take()]).toEqual([true, true, true, false])
    now += 100 // 0.1 s × 10/s = 1 个
    expect([b.take(), b.take()]).toEqual([true, false])
    now += 60_000
    expect([b.take(3), b.take()]).toEqual([true, false])
    expect(b.take(0)).toBe(true)
  })
})

describe('files auth:代 agent 打开(子协议 as.<agentId>)', () => {
  it('不带 ⇒ 令牌主人本人;带一个 ⇒ 那个 agent(判不判得过交给 authorizeItem);两个或空的 ⇒ not-found', () => {
    expect(asAgentFromProtocols([SUBPROTOCOL, 'bearer.x'])).toBeNull()
    expect(asAgentFromProtocols([SUBPROTOCOL, 'bearer.x', 'as.0f2c'])).toBe('0f2c')
    expect(() => asAgentFromProtocols([SUBPROTOCOL, 'as.a', 'as.b'])).toThrow('not-found')
    expect(() => asAgentFromProtocols([SUBPROTOCOL, 'as.'])).toThrow('not-found')
  })
})
