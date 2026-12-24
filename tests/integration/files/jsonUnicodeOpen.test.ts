import { createHash } from 'node:crypto'
import { expect, it, vi } from 'vitest'
import { applyJson, sameContent } from '../../../packages/files-core/src/content.mjs'
import { Fixture, filesConfig, machine, openPage, sleep, startFiles, startIssuer, waitFor } from './support.ts'

it('preserves original bytes on open and stays idle for equal JSON with an escaped NUL', async () => {
  const fx = new Fixture()
  await fx.connect()
  const issuer = await startIssuer()
  const config = filesConfig(await fx.filesLogin(), issuer.jwksUrl, { debounceMs: 100, maxDebounceMs: 300 })
  const service = await startFiles(config)
  const user = await fx.person('JSON author')
  const group = await fx.group(user, [])
  const original = String.raw`{ "z" : "\u0000", "a" : 3 }`
  const equivalent = JSON.stringify({ a: 3, z: '\0' })
  const file = await fx.file(group, user, 'example.json', 'application/json', original)
  const client = machine(service.url, await issuer.mint(user))
  const sends = vi.spyOn(client.socket, 'send')
  const queries = vi.spyOn(service.service.pool, 'query')
  const page = openPage(client, file, 0)
  const sha = (value: string) => createHash('sha256').update(value).digest('hex')
  const traffic = () => ({ frames: sends.mock.calls.length, queries: queries.mock.calls.length, stores: service.service.stats.stores })
  try {
    expect(sameContent('application/json', original, equivalent)).toBe(true)
    expect(sha(original)).not.toBe(sha(equivalent))

    await page.synced
    expect(page.doc.getMap('root').get('z')).toBe('\0')
    const stored = (await fx.row(file))!.inline_text!
    expect(Buffer.from(stored)).toEqual(Buffer.from(original))
    expect(sha(stored)).toBe(sha(original))
    expect(sends.mock.calls.length).toBeGreaterThan(0)
    expect(queries.mock.calls.length).toBeGreaterThan(0)

    // Exercise the page's value merge, then observe past the store deadline twice.
    page.doc.transact(() => applyJson(page.doc.getMap('root'), JSON.parse(equivalent)))
    await sleep(config.maxDebounceMs + 400)
    const idle = traffic()
    expect(idle.stores).toBe(0)
    await sleep(config.maxDebounceMs + 400)
    expect(traffic()).toEqual(idle)
    expect((await fx.row(file))!.inline_text).toBe(original)

    // A genuine value change still reaches storage through this connection.
    page.doc.getMap('root').set('a', 4)
    expect(await waitFor(async () => JSON.parse((await fx.row(file))!.inline_text!).a === 4, 5000)).toBeGreaterThanOrEqual(0)
    expect(JSON.parse((await fx.row(file))!.inline_text!)).toEqual({ z: '\0', a: 4 })
    expect(service.service.stats.stores).toBeGreaterThan(idle.stores)
  } finally {
    sends.mockRestore()
    queries.mockRestore()
    page.close()
    client.socket.destroy()
    await service.close()
    await issuer.close()
    await fx.cleanup()
  }
})
