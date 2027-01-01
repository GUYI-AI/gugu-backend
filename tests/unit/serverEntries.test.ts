import { readdirSync, readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

// The database gate (identity.request_gate) sees only what comes through the Data API. Everything else that takes a
// request is listed here. Adding one is a decision about its rate: list it with how it is limited.
const root = new URL('../../', import.meta.url)
const names = (path: string) => readdirSync(new URL(path, root), { withFileTypes: true })
  .filter((entry) => entry.isDirectory() && entry.name !== '_shared').map((entry) => entry.name).sort()
const edgeFunctions = [
  'account-deletion', // The caller's sign-in; deletion receipts. Its own attempt limits.
  'attachments', // The caller's sign-in, or the service key. Its own transfer limits.
  'bot-api', // A bot token, posted with the service key: the gate sees no account. Its own send limit.
  'face', // Public, one row read.
  'group-webhook', // A webhook URL, posted with the service key: the gate sees no account. Its own post limit.
  'server-info', // Public, no database.
  'server-login', // Sign-in pages and approvals.
]
const services = [
  'files', // The document server: its own sign-in check, no Data API.
  'installer', // Runs on the operator's machine.
]
// Also outside the gate, and the platform's: the sign-in server (/auth), Storage (/storage) and Realtime (/realtime).

describe('ways into the server', () => {
  it('are the listed edge functions and services', () => {
    expect(names('supabase/functions/'), 'list the new edge function here, with how it is limited').toEqual(edgeFunctions)
    expect(names('services/'), 'list the new service here, with how it is limited').toEqual(services)
  })

  it('serve through the wrapper that requires a rate tier', () => {
    const direct = readdirSync(new URL('supabase/functions/', root), { recursive: true, encoding: 'utf8' })
      .filter((file) => file.endsWith('.ts') && file !== '_shared/serve.ts')
      .filter((file) => /Deno\s*(\.\s*serve|\[\s*['"]serve)|std\/http\/server/.test(readFileSync(new URL('supabase/functions/' + file, root), 'utf8')))
    expect(direct, "use serve('default', handler) from _shared/serve.ts instead of Deno.serve").toEqual([])
  })
})
