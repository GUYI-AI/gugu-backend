// A one-time login for a user who already proved who they are: GoTrue admin generate_link (type magiclink)
// returns a hashed_token that the receiver exchanges once via verify / verifyOtp({ token_hash, type: 'magiclink' }).
// Used by server-login (approved poll).
//
// What the token is (GoTrue v2.189): single use (verify clears it); valid for GOTRUE_MAILER_OTP_EXP like an
// emailed code; minting replaces any unused email code of that user. Callers must never log it.
// generate_link creates an absent user, so the answer must name the same user id we minted for.
export interface MagiclinkSettings { url: string; serviceKey: string; fetch?: typeof fetch }
export interface MagiclinkUser { id: string; email: string }
/** `httpStatus` is Auth's answer status for the failure log; absent when Auth did not answer. */
export interface MagiclinkResult { tokenHash: string | null; httpStatus?: number }

export function magiclinkMinter(settings: MagiclinkSettings) {
  return async (user: MagiclinkUser): Promise<MagiclinkResult> => {
    // Unreachable or slow Auth is a failed mint like a refusal (no token), never an exception in the caller's handler.
    const response = await (settings.fetch ?? fetch)(`${settings.url.replace(/\/+$/, '')}/auth/v1/admin/generate_link`, {
      method: 'POST',
      headers: { apikey: settings.serviceKey, authorization: `Bearer ${settings.serviceKey}`, 'content-type': 'application/json' },
      body: JSON.stringify({ type: 'magiclink', email: user.email }),
      signal: AbortSignal.timeout(10_000),
    }).catch(() => null)
    if (!response) return { tokenHash: null }
    const data = (await response.json().catch(() => null)) as { id?: unknown; hashed_token?: unknown } | null
    const hash = data?.hashed_token
    const tokenHash = response.ok && data?.id === user.id && typeof hash === 'string' && hash ? hash : null
    return { tokenHash, httpStatus: response.status }
  }
}
