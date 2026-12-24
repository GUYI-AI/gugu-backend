/** Project only SQLSTATE or PostgREST's own code from a known database adapter. */
export function logDbCode(error: { code?: unknown } | undefined | null): { db_code?: string } {
  const code = error?.code
  return typeof code === 'string' && /^(?:[0-9A-Z]{5}|PGRST[0-9]{3})$/.test(code) ? { db_code: code } : {}
}
