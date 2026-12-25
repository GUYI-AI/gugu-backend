import { expect, it } from 'vitest'
import { installFoundation, installReleases } from '../../../scripts/foundation.mjs'

// Cloud setup sends the foundation, and then each release, as one Management API request (scripts/setup-cloud.mjs). Supabase
// answered a body of 2.99 MiB and refused 3 MiB with HTTP 413 (measured 2026-12-23): past that, no new Cloud project can
// install. When this fails, split the foundation into several requests; do not raise the limit.
const limit = 2.9 * 1024 * 1024

it('keeps every Cloud setup request below what the Supabase Management API accepts', async () => {
  let installed: string | undefined
  const sizes: number[] = []
  // The database of a new project, as far as the installer asks.
  const query = async (sql: string, readOnly = false) => {
    // The body scripts/setup-cloud.mjs sends for this statement.
    sizes.push(Buffer.byteLength(JSON.stringify({ query: sql, read_only: readOnly })))
    if (sql.startsWith('SELECT current_setting')) return [{ version: 170006, has_identity: false, has_billing: false, has_ledger: false, has_platform: true }]
    const digest = /VALUES\('foundation-v1','([0-9a-f]{64})'\)/.exec(sql)?.[1]
    if (digest) installed = digest
    if (sql.startsWith('SELECT indisvalid')) return [{ indisvalid: true, indisready: true }]
    if (sql.startsWith('SELECT digest')) return installed ? [{ digest: installed }] : []
    return []
  }
  expect((await installFoundation(query)).installed).toBe(true)
  await installReleases(query)
  const largest = Math.max(...sizes)
  // The foundation really went through here: it alone is over 2 MiB.
  expect(largest).toBeGreaterThan(2 * 1024 * 1024)
  expect(largest, `the largest request is ${(largest / 1024 / 1024).toFixed(2)} MiB`).toBeLessThan(limit)
})
