// The GitHub App's PR stamp links to /face/<id>.png. Keep those links working, including old
// versioned ones, but point defaults at the actual WebP bytes the client ships.
import { isLookAvatarUrl } from './client-shared/agentFace.mjs'
import { hash32 } from './client-shared/avatarPalette.mjs'
import client from './client-shared/source.json' with { type: 'json' }

export const FACE_SHORT_CACHE = 'public, max-age=300'

const FACE_PATH = /\/face\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.png$/

export interface AgentRow {
  type: string | null
  avatar: string | null
}

export interface FaceDeps {
  /** The one row read: the identity's type and avatar field, or null when there is none. */
  readIdentity(id: string): Promise<AgentRow | null>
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

// Match apps/desktop/src/lib/account/identityFace.ts. New portraits must not remap existing ids.
const ORIGINAL_FACE_COUNT = 224

function defaultPortrait(id: string): string {
  const slot = String(hash32(id) % ORIGINAL_FACE_COUNT + 1).padStart(3, '0')
  return `https://raw.githubusercontent.com/${client.repository}/${client.commit}/apps/desktop/public/assets/faces/agent/${slot}.webp`
}

const answer = (status: number, headers: Record<string, string>) => new Response(null, { status, headers })

export async function handleFace(request: Request, deps: FaceDeps): Promise<Response> {
  if (request.method !== 'GET' && request.method !== 'HEAD') return answer(405, { Allow: 'GET, HEAD' })
  const url = new URL(request.url)
  const id = FACE_PATH.exec(url.pathname)?.[1]
  if (!id) return answer(404, { 'Cache-Control': FACE_SHORT_CACHE })
  const row = await deps.readIdentity(id)
  if (row?.type !== 'agent') return answer(404, { 'Cache-Control': FACE_SHORT_CACHE })
  const location = picture(row.avatar) ?? defaultPortrait(id)
  return answer(302, { Location: location, 'Cache-Control': FACE_SHORT_CACHE })
}
