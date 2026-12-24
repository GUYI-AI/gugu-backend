/** Keep the exception's type label, never an arbitrary value placed in Error.name. */
export function logErrorType(error: unknown): string {
  if (!(error instanceof Error)) return 'unknown'
  try {
    const name = error.name
    return typeof name === 'string' && /^(?:Error|[A-Z][A-Za-z0-9]{0,47}(?:Error|Exception|Fault))$/.test(name) ? name : 'unknown'
  } catch {
    return 'unknown'
  }
}
