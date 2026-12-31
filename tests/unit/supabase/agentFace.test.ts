import { describe, expect, it, vi } from 'vitest'

import { FACE_SHORT_CACHE, handleFace, type AgentRow } from '../../../supabase/functions/_shared/agent-face-core.ts'
import client from '../../../supabase/functions/_shared/client-shared/source.json' with { type: 'json' }

const AGENT = '7d0b3430-6ce4-4d6f-838b-798219de4783'
const base = `https://backend.invalid/functions/v1/face/${AGENT}.png`
const portraits = `https://raw.githubusercontent.com/GUYI-AI/gugu/${client.commit}/apps/desktop/public/assets/faces/agent`

function deps(row: AgentRow | null) {
  return { readIdentity: vi.fn(async () => row) }
}

describe('the agent face function', () => {
  it('sends an uploaded picture by one row read, cached briefly', async () => {
    const d = deps({ type: 'agent', avatar: 'https://cdn.example/avatars/a.png' })
    const response = await handleFace(new Request(base), d)
    expect(response.status).toBe(302)
    expect(response.headers.get('Location')).toBe('https://cdn.example/avatars/a.png')
    expect(response.headers.get('Cache-Control')).toBe(FACE_SHORT_CACHE)
    expect(d.readIdentity).toHaveBeenCalledExactlyOnceWith(AGENT)
  })

  // Expected filenames from the pinned client's identityFace → faceImageUrl.
  it.each([
    [AGENT, '131'],
    ['ed76d025-92f7-42a4-a6e8-87ce3aa75fc4', '178'],
    ['54ab9b44-1552-4379-ad53-4554fa76041a', '100'],
    ['00000000-0000-4000-8000-000000000065', '001'],
    ['00000000-0000-4000-8000-000000000859', '224'],
  ])('redirects %s to the client portrait %s', async (id, slot) => {
    const d = deps({ type: 'agent', avatar: null })
    const response = await handleFace(new Request(base.replace(AGENT, id)), d)
    expect(response.status).toBe(302)
    expect(response.headers.get('Location')).toBe(`${portraits}/${slot}.webp`)
    expect(response.headers.get('Cache-Control')).toBe(FACE_SHORT_CACHE)
    expect(d.readIdentity).toHaveBeenCalledExactlyOnceWith(id)
  })

  it.each([null, '/assets/legacy.png', 'https://x.invalid/storage/v1/object/public/avatars/agent-look/v1/sky.webp?rest=calm'])(
    'redirects old versioned links and system pictures on HEAD (avatar %s)', async (avatar) => {
      const response = await handleFace(new Request(`${base}?v=0000000000000000`, { method: 'HEAD' }), deps({ type: 'agent', avatar }))
      expect(response.status).toBe(302)
      expect(response.headers.get('Location')).toBe(`${portraits}/131.webp`)
      expect(response.body).toBeNull()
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
})
