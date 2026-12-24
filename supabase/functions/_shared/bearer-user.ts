// Who is calling with a login token (desktop, phone app): the token counts only after GoTrue `/user`
// verified it (signature + live session). Used by server-login (grant / app approval).
export interface BearerSettings { url: string; anonKey: string; fetch?: typeof fetch }
/** accountKind: Auth's server-set app_metadata.gugu_account_kind; absent means a personal account. */
export interface BearerUser { id: string; email: string | null; accountKind: string }
/** Auth answered 5xx: the token is neither accepted nor refused. */
export class AuthUnavailable extends Error { constructor() { super('authentication_unavailable') } }

export async function bearerUser(req: Request, settings: BearerSettings): Promise<BearerUser | null> {
  const bearer = req.headers.get('authorization')?.match(/^Bearer\s+(.+)$/i)?.[1]
  if (!bearer) return null
  const who = await (settings.fetch ?? fetch)(`${settings.url.replace(/\/+$/, '')}/auth/v1/user`, {
    headers: { apikey: settings.anonKey, authorization: `Bearer ${bearer}` },
  })
  // An Auth outage is not "signed out": the caller decides what to answer.
  if (who.status >= 500) throw new AuthUnavailable()
  const user = (await who.json().catch(() => ({}))) as { id?: unknown; email?: unknown; app_metadata?: { gugu_account_kind?: unknown } | null }
  if (!who.ok || typeof user.id !== 'string' || !user.id) return null
  const kind = user.app_metadata?.gugu_account_kind
  return { id: user.id, email: typeof user.email === 'string' && user.email ? user.email : null, accountKind: typeof kind === 'string' && kind ? kind : 'personal' }
}
