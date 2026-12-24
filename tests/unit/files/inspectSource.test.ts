import { createHash } from 'node:crypto'

import { describe, expect, it } from 'vitest'

import { inspectSource } from '../../../services/files/src/inspect.mjs'

/**
 * inspectSource(内部口 POST /inspect 的核心)对一个内存里的来源:流式算 sha256、数字节、留前缀,超过 limit 就停。
 * 来源是内存流,不走端口;服务真起在端口上、attachments 函数那一端对它的整条路在 tests/integration/files/inspect.test.ts。
 */
const MiB = 1024 * 1024
const CHUNK = 64 * 1024

/** 内容随位置变;按 64 KiB 一块吐出来。 */
const pattern = (size: number) => {
  const bytes = new Uint8Array(size)
  for (let i = 0; i < size; i++) bytes[i] = (i * 31 + (i >> 16)) & 0xff
  return bytes
}
const BIG = pattern(MiB + 17)

/** 一个内存里的来源:/object 报 content-length,/chunked 不报;记下请求头。 */
function source() {
  const seen: { headers?: Headers } = {}
  const fetch = async (input: string | URL | Request, init?: RequestInit) => {
    seen.headers = new Headers(init?.headers)
    const path = new URL(String(input)).pathname
    if (path === '/missing') return new Response('<Error/>', { status: 404 })
    if (path === '/no-etag') return new Response('x', { status: 200 })
    let offset = 0
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (offset >= BIG.length) return controller.close()
        controller.enqueue(BIG.slice(offset, offset + CHUNK))
        offset += CHUNK
      },
    })
    return new Response(body, { status: 200, headers: { etag: '"abc"', ...(path === '/chunked' ? {} : { 'content-length': String(BIG.length) }) } })
  }
  return { fetch: fetch as typeof globalThis.fetch, seen }
}
const URL_BASE = 'http://source.invalid'

describe('inspectSource 对内存来源', () => {
  it('流式读完来源:sha256、字节数、ETag 与前缀;带上调用方签好的请求头', async () => {
    for (const path of ['/object', '/chunked']) {
      const src = source()
      const r = await inspectSource({ source: { url: URL_BASE + path, headers: { Authorization: 'OSS4 signed' } }, limit: BIG.length, retain: 1000 }, { fetch: src.fetch })
      expect(r.sha256).toBe(createHash('sha256').update(BIG).digest('hex'))
      expect(r.sizeBytes).toBe(BIG.length)
      expect(r.etag).toBe('"abc"')
      expect(new Uint8Array(r.prefix)).toEqual(BIG.subarray(0, 1000))
      expect(src.seen.headers?.get('authorization')).toBe('OSS4 signed')
      expect(src.seen.headers?.get('accept-encoding')).toBe('identity')
    }
  })

  it('超过 limit 一个字节就拒(报了长度的、没报长度的都一样)', async () => {
    for (const path of ['/object', '/chunked']) {
      await expect(inspectSource({ source: { url: URL_BASE + path }, limit: BIG.length - 1, retain: 512 }, { fetch: source().fetch }))
        .rejects.toMatchObject({ reason: 'too-large', status: 413 })
    }
  })

  it('来源不在 ⇒ 404;没有 ETag ⇒ 502', async () => {
    await expect(inspectSource({ source: { url: URL_BASE + '/missing' }, limit: 10, retain: 512 }, { fetch: source().fetch }))
      .rejects.toMatchObject({ reason: 'source-missing', status: 404 })
    await expect(inspectSource({ source: { url: URL_BASE + '/no-etag' }, limit: 10, retain: 512 }, { fetch: source().fetch }))
      .rejects.toMatchObject({ reason: 'source-unreadable', status: 502 })
  })

  it('请求不合规 ⇒ 400,不去读来源', async () => {
    for (const body of [{}, { source: { url: 'file:///etc/passwd' }, limit: 1, retain: 1 }, { source: { url: URL_BASE }, limit: 0, retain: 1 },
      { source: { url: URL_BASE, headers: { a: 1 } }, limit: 1, retain: 1 }]) {
      const src = source()
      await expect(inspectSource(body, { fetch: src.fetch })).rejects.toMatchObject({ reason: 'bad-request', status: 400 })
      expect(src.seen.headers).toBeUndefined()
    }
  })
})
