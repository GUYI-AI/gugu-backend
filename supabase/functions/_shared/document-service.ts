// A text document as the file service has it now (services/files GET /:id): the read every download of one makes, a
// member's (the attachments function, with the member's token) and a group bot's (bot-api, with the service key as the
// bot). No platform imports: the edge entry points pass their environment and capability read.
import { type AttachmentsDeps, Refusal } from './attachments-core.ts'
import { LEGACY_DOCUMENT_LEASE_SECONDS, legacyDocumentLeaseKey, signDocumentLease } from './legacy-document-lease.ts'
import { secretKey } from './project-keys.ts'

type Env = (key: string) => string

/** The file service: GUGU_FILES_URL, else the public stack's /files (the gateway route). */
export const filesServiceUrl = (env: Env) =>
  (env('GUGU_FILES_URL') || `${env('GUGU_PUBLIC_SUPABASE_URL') || env('SUPABASE_URL')}/files`).replace(/\/$/, '')

/**
 * The file service's answer for a text document now: stored first, text and updated_at from one row. `authorization` is
 * the reader's (a member's token), or the service key with `agent` (the bot it reads as: the file service reads as the
 * agent a service-keyed read names, and only then); `asAgent` is the agent a member reads as.
 */
export function documentNowVia(files: string, authorization: string, agent: string | null = null): NonNullable<AttachmentsDeps['documentNow']> {
  return async (item, asAgent) => {
    const as = asAgent ?? agent
    const response = await fetch(`${files}/${item}`, { headers: { Authorization: authorization, ...(as ? { 'X-Gugu-As-Agent': as } : {}) },
      signal: AbortSignal.timeout(35_000) })
    const answer = await response.json()
    if (!response.ok || typeof answer.text !== 'string' || typeof answer.updatedAt !== 'string') {
      throw new Refusal(response.status === 404 ? 404 : 502, answer.error ?? 'document_unreadable', 'The text document could not be read')
    }
    return { text: answer.text, updatedAt: answer.updatedAt }
  }
}

/** @@@legacy-shim: a released client's link to a text document's text (the attachments function's `document-text`). */
export function legacyDocumentLinkVia(env: Env): NonNullable<AttachmentsDeps['legacyDocumentLink']> {
  return async (item, sha256) => {
    const expires = Math.floor(Date.now() / 1000) + LEGACY_DOCUMENT_LEASE_SECONDS
    const token = await signDocumentLease(await legacyDocumentLeaseKey(secretKey(env)), { item, sha256, expires })
    return { url: `${(env('GUGU_PUBLIC_SUPABASE_URL') || env('SUPABASE_URL')).replace(/\/$/, '')}/functions/v1/attachments/document-text?t=${token}`,
      expiresAt: new Date(expires * 1000).toISOString() }
  }
}

// Whether this installation runs the document service (`collab_files` in public.capabilities()), read once a minute by
// this worker (a failed read is asked again). anon may call it; service_role may not.
let documentService: { readAt: number; present: boolean } | null = null

/** Without the service, documents are read-only and read from their row (attachments-core, file-transfer-core). */
export async function documentsAsInstalled(deps: Partial<Pick<AttachmentsDeps, 'documentReplacement' | 'documentNow' | 'documentText'>>,
  capabilities: () => Promise<{ data: unknown; error: unknown }>): Promise<void> {
  if (!documentService || Date.now() - documentService.readAt >= 60_000) {
    const { data, error } = await capabilities()
    const list = (data as { capabilities?: unknown } | null)?.capabilities
    if (error || !Array.isArray(list)) throw new Error('Could not read the installation capabilities')
    documentService = { readAt: Date.now(), present: list.includes('collab_files') }
  }
  if (documentService.present) return
  delete deps.documentReplacement
  delete deps.documentNow
  delete deps.documentText
}
