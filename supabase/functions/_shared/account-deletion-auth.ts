import type { AccountAuth, Caller } from './account-deletion-operation-core.ts';

interface Settings { url: string; anonKey: string; serviceKey: string; fetch?: typeof fetch }
// The address that proves who is asking, the same one the database compares (account_deletion_private.sign_in_address):
// an account made with a phone number proves by that number, any other by its email, by a number only when it has no
// email. A number has no '@'.
const isPhone = (address: string) => !address.includes('@');
const otpBody = (address: string) => isPhone(address) ? { phone: address } : { email: address };
export function accountDeletionAuth(settings: Settings): AccountAuth {
  const request = settings.fetch ?? fetch;
  const root = settings.url.replace(/\/+$/, '');
  async function call(path: string, method: string, key: string, bearer: string, body?: unknown, timeout = 15_000) {
    const response = await request(root + path, { method, signal: AbortSignal.timeout(timeout),
      headers: { apikey: key, authorization: 'Bearer ' + bearer, 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    const data = await response.json().catch(() => null);
    return { status: response.status, ok: response.ok, data };
  }
  function sessionId(token: string): string | null {
    try {
      // The exact token is first verified by Auth /user. Decoding here never
      // substitutes for verification; the DB also checks the live session row.
      const part = token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/');
      const value = JSON.parse(atob(part.padEnd(Math.ceil(part.length / 4) * 4, '=')));
      return typeof value.session_id === 'string' && /^[0-9a-f-]{36}$/i.test(value.session_id) ? value.session_id : null;
    } catch { return null; }
  }
  async function exists(id: string): Promise<'present' | 'absent' | 'unknown'> {
    try {
      const found = await call('/auth/v1/admin/users/' + encodeURIComponent(id), 'GET', settings.serviceKey, settings.serviceKey, undefined, 5_000);
      if (found.status === 404) return 'absent';
      return found.ok && found.data?.id === id ? 'present' : 'unknown';
    } catch { return 'unknown'; }
  }
  return {
    async currentUser(token): Promise<Caller | null> {
      const found = await call('/auth/v1/user', 'GET', settings.anonKey, token, undefined, 5_000);
      if (found.status >= 500) throw new Error('authentication_unavailable');
      const id = sessionId(token), user = found.data;
      const phone = user?.phone_confirmed_at && user.phone ? user.phone : null;
      const email = user?.email_confirmed_at && user.email && !user.email.endsWith('@machine.gugu.invalid') ? user.email : null;
      const address = user?.app_metadata?.provider === 'phone' ? phone ?? email : email ?? phone;
      return found.ok && typeof user?.id === 'string' && typeof address === 'string' && address && id
        ? { id: user.id, email: address, sessionId: id } : null;
    },
    async sendCode(email) {
      return (await call('/auth/v1/otp', 'POST', settings.anonKey, settings.anonKey, { ...otpBody(email), create_user: false })).ok;
    },
    async verifyCode(email, code) {
      const verified = await call('/auth/v1/verify', 'POST', settings.anonKey, settings.anonKey,
        { type: isPhone(email) ? 'sms' : 'email', ...otpBody(email), token: code });
      const data = verified.data;
      if (!verified.ok || typeof data?.access_token !== 'string') return null;
      // Consume and revoke the temporary verification session, never returning
      // any token to the deletion caller or sharing the client's auth storage.
      const revoked = await call('/auth/v1/logout?scope=local', 'POST', settings.anonKey, data.access_token, {});
      if (!revoked.ok && revoked.status !== 401) throw new Error('verification_session_cleanup_failed');
      const address = isPhone(email) ? data.user?.phone : data.user?.email;
      return typeof data.user?.id === 'string' && typeof address === 'string' ? { id: data.user.id, email: address } : null;
    },
    async hardDelete(id) {
      const before = await exists(id);
      if (before === 'absent') return 'absent';
      if (before === 'unknown') return 'unknown';
      try {
        await call('/auth/v1/admin/users/' + encodeURIComponent(id), 'DELETE', settings.serviceKey,
          settings.serviceKey, { should_soft_delete: false }, 20_000);
      } catch { /* an uncertain outcome is reconciled without an overlapping retry */ }
      const after = await exists(id);
      if (after === 'absent') return 'absent';
      // A completed HTTP response (including a gateway error), and an account
      // that is still present, do not prove the DELETE transaction terminated.
      // No current transport response authorizes a second destructive attempt.
      return 'unknown';
    },
  };
}
