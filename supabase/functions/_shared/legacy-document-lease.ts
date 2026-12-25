// @@@legacy-shim - the bytes of a text document for a client that reads every file from a signed link.
//
// A text document holds no object (20261203000000_one_file_one_object): its content is its live text. Clients released
// before Beta 47098862523 (0.3.15 and every stable before it) read a `managed-object` answer by fetching `url` from
// file-download, and know no other way: no `accept`, no inline text. Their link is this function's own route,
// `document-text?t=<lease>`, which answers the document's stored text while it is still the text the lease was signed for.
//
// Who signs: the attachments function, in file-download, after `workspace_get_as` has let the reader see the item.
// Key: the installation's own random one (20261225093000_document_lease_key), never an API key: those can be a public
// default, and anyone could then sign.
// A lease lives LEGACY_DOCUMENT_LEASE_SECONDS: the client fetches its link right after it is signed, and signs again on a
// 403 past `expires_at` (its remoteSource does).
// Removed with the other one-file-one-object shims once the oldest supported stable client is one built from gugu
// 46d17bc564 or later (the first to read a document's text inline: `readLiveDocument`).

import type { Rpc } from './attachments-core.ts'

export const LEGACY_DOCUMENT_LEASE_SECONDS = 60

const encoder = new TextEncoder()
const base64url = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
const unbase64url = (text: string): Uint8Array<ArrayBuffer> => Uint8Array.from(atob(text.replace(/-/g, '+').replace(/_/g, '/')), c => c.charCodeAt(0))

/** The lease key, read with a service_role client on schema chat. */
export async function legacyDocumentLeaseKey(serviceRpc: Rpc): Promise<CryptoKey> {
  const { data, error } = await serviceRpc('legacy_document_lease_key', {})
  if (error || typeof data !== 'string' || !data) throw new Error('Could not read the document lease key')
  return crypto.subtle.importKey('raw', encoder.encode(data), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify'])
}

// The key never changes, and every download of a text document signs a link: a worker reads it once (a failed read is
// asked again).
let workerKey: Promise<CryptoKey> | null = null
export const workerDocumentLeaseKey = (serviceRpc: Rpc): Promise<CryptoKey> => workerKey ??= legacyDocumentLeaseKey(serviceRpc)
  .catch((error: unknown) => { workerKey = null; throw error })

export type DocumentLease = { item: string; sha256: string; expires: number }

export async function signDocumentLease(key: CryptoKey, lease: DocumentLease): Promise<string> {
  const payload = base64url(encoder.encode(JSON.stringify({ i: lease.item, s: lease.sha256, e: lease.expires })))
  return `${payload}.${base64url(new Uint8Array(await crypto.subtle.sign('HMAC', key, encoder.encode(payload))))}`
}

/** The lease a token names, or why it names none: forged, malformed or expired (`now` in ms). */
export async function readDocumentLease(key: CryptoKey, token: string, now: number): Promise<DocumentLease | 'invalid' | 'expired'> {
  const [payload, mac, extra] = token.split('.')
  if (!payload || !mac || extra !== undefined) return 'invalid'
  let signature: Uint8Array<ArrayBuffer>
  try { signature = unbase64url(mac) } catch { return 'invalid' }
  if (!await crypto.subtle.verify('HMAC', key, signature, encoder.encode(payload))) return 'invalid'
  const claims = JSON.parse(new TextDecoder().decode(unbase64url(payload))) as { i?: unknown; s?: unknown; e?: unknown }
  if (typeof claims.i !== 'string' || typeof claims.s !== 'string' || typeof claims.e !== 'number') return 'invalid'
  return claims.e * 1000 <= now ? 'expired' : { item: claims.i, sha256: claims.s, expires: claims.e }
}

const sha256Hex = async (bytes: Uint8Array<ArrayBuffer>) => [...new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))].map(b => b.toString(16).padStart(2, '0')).join('')

/**
 * The answer to a link's GET: the text as UTF-8 while it is still what the lease was signed for (409 once it moved on: the
 * client asks again and finds the file changed). A released client resumes a read past a chunk it already holds with
 * `Range: bytes=<offset>-` (gugu 07312838 packages/core/src/cloud/fileProviders.ts:61) and takes only a 206 with the exact
 * `content-range` for it.
 */
export async function documentTextResponse(lease: DocumentLease, text: string | null, range: string | null): Promise<Response> {
  if (text === null) return new Response('gone', { status: 404 })
  const bytes = encoder.encode(text)
  if (await sha256Hex(bytes) !== lease.sha256) return new Response('changed', { status: 409 })
  const headers = { 'content-type': 'application/octet-stream', 'cache-control': 'no-store', 'accept-ranges': 'bytes' }
  if (range === null) return new Response(bytes, { status: 200, headers: { ...headers, 'content-length': String(bytes.byteLength) } })
  // A document is at most 1 MiB, one lane (8 MiB a lane): the only range asked is the open-ended resume.
  const start = Number(/^bytes=(\d+)-$/.exec(range.trim())?.[1] ?? NaN)
  if (!Number.isSafeInteger(start) || start >= bytes.byteLength) {
    return new Response(null, { status: 416, headers: { ...headers, 'content-range': `bytes */${bytes.byteLength}` } })
  }
  const last = bytes.byteLength - 1
  return new Response(bytes.slice(start), { status: 206,
    headers: { ...headers, 'content-length': String(last + 1 - start), 'content-range': `bytes ${start}-${last}/${bytes.byteLength}` } })
}
