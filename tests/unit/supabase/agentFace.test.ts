import { describe, expect, it, vi } from 'vitest'

import { FACE_IMMUTABLE_CACHE, FACE_SHORT_CACHE, handleFace, type AgentRow } from '../../../supabase/functions/_shared/agent-face-core.ts'
import { agentBeamSvg } from '../../../supabase/functions/_shared/client-shared/agentFace.mjs'
import { initWasm, Resvg } from '../../../supabase/functions/face/resvg/index.mjs'
import { RESVG_WASM_BASE64 } from '../../../supabase/functions/face/resvg/wasm.ts'

const AGENT = '7d0b3430-6ce4-4d6f-838b-798219de4783'
const base = `https://backend.invalid/functions/v1/face/${AGENT}.png`
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47])

function deps(row: AgentRow | null) {
  const readIdentity = vi.fn(async () => row)
  const render = vi.fn(async () => PNG)
  return { readIdentity, render }
}
const versionedLocation = async (row: AgentRow) => (await handleFace(new Request(base), deps(row))).headers.get('Location')!

describe('the agent face function', () => {
  it('sends an uploaded picture by one row read, cached briefly', async () => {
    const d = deps({ type: 'agent', avatar: 'https://cdn.example/avatars/a.png' })
    const response = await handleFace(new Request(base), d)
    expect(response.status).toBe(302)
    expect(response.headers.get('Location')).toBe('https://cdn.example/avatars/a.png')
    expect(response.headers.get('Cache-Control')).toBe(FACE_SHORT_CACHE)
    expect(d.readIdentity).toHaveBeenCalledExactlyOnceWith(AGENT)
    expect(d.render).not.toHaveBeenCalled()
  })

  it.each([null, 'https://x.invalid/storage/v1/object/public/avatars/agent-look/v1/sky.webp?rest=calm'])(
    'answers an unversioned beam face with one row read and a short-cached redirect to its version (avatar %s)', async (avatar) => {
      const d = deps({ type: 'agent', avatar })
      const response = await handleFace(new Request(base), d)
      expect(response.status).toBe(302)
      expect(response.headers.get('Location')).toMatch(new RegExp(`^${AGENT}\\.png\\?v=[0-9a-f]{16}$`))
      expect(response.headers.get('Cache-Control')).toBe(FACE_SHORT_CACHE)
      expect(d.readIdentity).toHaveBeenCalledTimes(1)
      expect(d.render).not.toHaveBeenCalled()
    })

  it('draws the app\'s own beam face at its version, cached for a year', async () => {
    const row = { type: 'agent', avatar: null }
    const location = await versionedLocation(row)
    const d = deps(row)
    const response = await handleFace(new Request(new URL(location, base)), d)
    expect(response.status).toBe(200)
    expect(response.headers.get('Content-Type')).toBe('image/png')
    expect(response.headers.get('Cache-Control')).toBe(FACE_IMMUTABLE_CACHE)
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(PNG)
    expect(d.readIdentity).toHaveBeenCalledTimes(1)
    expect(d.render).toHaveBeenCalledExactlyOnceWith(agentBeamSvg(AGENT, 'light'))
  })

  it('sends an outdated version to the current one', async () => {
    const d = deps({ type: 'agent', avatar: null })
    const response = await handleFace(new Request(`${base}?v=0000000000000000`), d)
    expect(response.status).toBe(302)
    expect(response.headers.get('Location')).toBe(await versionedLocation({ type: 'agent', avatar: null }))
    expect(d.render).not.toHaveBeenCalled()
  })

  it.each([[{ type: 'human', avatar: null }], [null]])('serves agents only: %j is not found', async (row) => {
    const response = await handleFace(new Request(base), deps(row))
    expect(response.status).toBe(404)
    expect(response.headers.get('Cache-Control')).toBe(FACE_SHORT_CACHE)
  })

  it('reads nothing for an address that is not a face, and answers only GET and HEAD', async () => {
    const d = deps({ type: 'agent', avatar: null })
    expect((await handleFace(new Request('https://backend.invalid/functions/v1/face/not-an-id.png'), d)).status).toBe(404)
    expect((await handleFace(new Request(base, { method: 'POST' }), d)).status).toBe(405)
    expect(d.readIdentity).not.toHaveBeenCalled()
  })

  it('renders the beam with the vendored resvg into a 64 px PNG', async () => {
    await initWasm(Buffer.from(RESVG_WASM_BASE64, 'base64'))
    const png: Uint8Array = new Resvg(agentBeamSvg(AGENT, 'light'), { fitTo: { mode: 'width', value: 64 } }).render().asPng()
    expect([...png.subarray(0, 4)]).toEqual([0x89, 0x50, 0x4e, 0x47])
    const view = new DataView(png.buffer, png.byteOffset)
    expect([view.getUint32(16), view.getUint32(20)]).toEqual([64, 64])
  })
})
