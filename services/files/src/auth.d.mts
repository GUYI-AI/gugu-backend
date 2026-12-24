import type { Pool } from 'pg'

export const SUBPROTOCOL: 'gugu-files.v1'
export function isUuid(value: unknown): value is string
export class Denied extends Error {
  constructor(reason: string, status?: number)
  reason: string
  status: number
}
export function offeredProtocols(header: string | null | undefined): string[]
export function bearerFromProtocols(offered: string[]): string | null
export function asAgentFromProtocols(offered: string[]): string | null
export function bearerFromAuthorization(header: string | null | undefined): string | null

export interface Identity {
  userId: string
  exp: number
  sessionId: string | null
}
export function createVerifier(options: {
  /** The platform's key set (FILES_JWKS_FILE), the one the edge functions verify with; or jwksUrl, exactly one. */
  jwks: { keys: JsonWebKey[] } | null
  jwksUrl: string | null
  jwtIssuer: string | null
}): (token: string | null, readAs?: string | null) => Promise<Identity>

export interface Grant {
  chatId: string
  epoch: number
  contentType: string
  kind: string
  actorId: string
  actorName: string
  sessionRequired: boolean
}
export function authorizeItem(pool: Pool, itemId: string, userId: string, asAgent: string | null, sessionId?: string | null): Promise<Grant>
