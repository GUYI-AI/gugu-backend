import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'

import { describe, expect, it } from 'vitest'

import { RESVG_WASM_BASE64 } from '../../../supabase/functions/face/resvg/wasm.ts'

// The face function's SVG rasterizer is the published @resvg/resvg-wasm, unmodified: the edge runtime cannot fetch it,
// so the function ships a copy — the glue and types as files, the wasm inside wasm.ts — and the copy may only be that
// release's bytes.
const dir = new URL('../../../supabase/functions/face/resvg/', import.meta.url)
const pin = JSON.parse(readFileSync(new URL('source.json', dir), 'utf8')) as {
  package: string
  version: string
  files: string[]
  embedded: Record<string, { module: string; sha256: string }>
}
const release = async (name: string) => {
  const url = `https://unpkg.com/${pin.package}@${pin.version}/${name}`
  const response = await fetch(url)
  if (!response.ok) throw new Error(`Cannot read the pinned release: HTTP ${response.status} (${url})`)
  return { url, bytes: Buffer.from(await response.arrayBuffer()) }
}

describe('vendored resvg', () => {
  it.each(pin.files)('%s is byte-identical to the pinned npm release', async (name) => {
    const { url, bytes } = await release(name)
    // Refresh: copy every file of one release together and move the version.
    expect(bytes.equals(readFileSync(new URL(name, dir))), `${name} differs from ${url}`).toBe(true)
  })

  // The wasm is 2.5 MB: its download alone took 4–7 s on a test machine, past the default 5 s.
  it('the embedded wasm decodes to the pinned npm release, byte for byte', async () => {
    const embedded = Buffer.from(RESVG_WASM_BASE64, 'base64')
    expect(createHash('sha256').update(embedded).digest('hex')).toBe(pin.embedded['index_bg.wasm'].sha256)
    const { url, bytes } = await release('index_bg.wasm')
    expect(bytes.equals(embedded), `wasm.ts differs from ${url}`).toBe(true)
  }, 60_000)
})
