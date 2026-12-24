// @@@agent-face — an agent's face at an address anything outside the app can load: the GitHub App puts it beside the name
// in the PRs an agent opens. Nothing in the app calls it. The face is the app's own (client-shared/agentFace.mjs, pinned to
// the client): the uploaded picture, else the beam seeded by the agent's id.
//
// Every request reads one identity row and nothing else, so a link shared widely costs no more than that:
//   · not an agent                       → 404, cached briefly;
//   · an uploaded picture                → 302 to it, cached briefly (a new picture shows within minutes);
//   · the beam, no or an outdated `v`    → 302 to `?v=<hash of the face's SVG>`, cached briefly;
//   · the beam at its current `v`        → the PNG, cached for a year: that address only ever means this one image.
// `v` hashes the SVG, not the avatar field: a change to how the face is drawn is a new address too.
import { agentBeamSvg, isLookAvatarUrl } from './client-shared/agentFace.mjs'

export const FACE_SHORT_CACHE = 'public, max-age=300'
export const FACE_IMMUTABLE_CACHE = 'public, max-age=31536000, immutable'

const FACE_PATH = /\/face\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.png$/

export interface AgentRow {
  type: string | null
  avatar: string | null
}

export interface FaceDeps {
  /** The one row read: the identity's type and avatar field, or null when there is none. */
  readIdentity(id: string): Promise<AgentRow | null>
  /** The face's SVG as PNG bytes. */
  render(svg: string): Promise<Uint8Array>
}

/** An uploaded picture's address; null for none, a look address (looks are the assistant's alone) or anything not a URL. */
function picture(avatar: string | null): string | null {
  const value = avatar?.trim()
  if (!value || isLookAvatarUrl(value)) return null
  try {
    const url = new URL(value)
    return url.protocol === 'https:' || url.protocol === 'http:' ? url.href : null
  } catch {
    return null
  }
}

async function faceVersion(svg: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(svg)))
  return Array.from(digest.subarray(0, 8), (byte) => byte.toString(16).padStart(2, '0')).join('')
}

const answer = (status: number, headers: Record<string, string>, body: BodyInit | null = null) =>
  new Response(body, { status, headers })

export async function handleFace(request: Request, deps: FaceDeps): Promise<Response> {
  if (request.method !== 'GET' && request.method !== 'HEAD') return answer(405, { Allow: 'GET, HEAD' })
  const url = new URL(request.url)
  const id = FACE_PATH.exec(url.pathname)?.[1]
  if (!id) return answer(404, { 'Cache-Control': FACE_SHORT_CACHE })
  const row = await deps.readIdentity(id)
  if (row?.type !== 'agent') return answer(404, { 'Cache-Control': FACE_SHORT_CACHE })
  const uploaded = picture(row.avatar)
  if (uploaded) return answer(302, { Location: uploaded, 'Cache-Control': FACE_SHORT_CACHE })
  const svg = agentBeamSvg(id, 'light')
  const version = await faceVersion(svg)
  if (url.searchParams.get('v') !== version) {
    return answer(302, { Location: `${id}.png?v=${version}`, 'Cache-Control': FACE_SHORT_CACHE })
  }
  const png = await deps.render(svg)
  return answer(200, { 'Content-Type': 'image/png', 'Cache-Control': FACE_IMMUTABLE_CACHE },
    // A copy on its own ArrayBuffer: a Response body takes no view of a shared or resizable buffer.
    request.method === 'HEAD' ? null : png.slice())
}
