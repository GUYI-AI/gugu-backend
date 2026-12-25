import { describe, expect, it } from 'vitest'
import { documentTextResponse, legacyDocumentLeaseKey, readDocumentLease, signDocumentLease, workerDocumentLeaseKey } from '../../../supabase/functions/_shared/legacy-document-lease'

// A released client reads a text document from a signed link to its text.
const sha256 = async (text: string) => [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)))]
  .map(b => b.toString(16).padStart(2, '0')).join('')
const stored = (value: string | null) => async () => ({ data: value, error: null })
const item = '22222222-2222-4222-8222-222222222222'

describe('a legacy document lease', () => {
  it('is read back only with the key it was signed with, and only until it expires', async () => {
    const key = await legacyDocumentLeaseKey(stored('installation-a'))
    const lease = { item, sha256: await sha256('# now'), expires: 1_000 }
    const token = await signDocumentLease(key, lease)
    expect(await readDocumentLease(key, token, 999_000)).toEqual(lease)
    expect(await readDocumentLease(key, token, 1_000_000)).toBe('expired')
    // Another installation's key does not read it.
    expect(await readDocumentLease(await legacyDocumentLeaseKey(stored('installation-b')), token, 999_000)).toBe('invalid')
    const [payload, mac] = token.split('.')
    const forged = btoa(JSON.stringify({ i: 'other', s: lease.sha256, e: 1_000 })).replace(/=+$/, '')
    expect(await readDocumentLease(key, `${forged}.${mac}`, 999_000)).toBe('invalid')
    expect(await readDocumentLease(key, `${payload}`, 999_000)).toBe('invalid')
  })

  it('is not signed when the installation has no key', async () => {
    await expect(legacyDocumentLeaseKey(stored(null))).rejects.toThrow('Could not read the document lease key')
  })

  it('asks for the key once per worker, and again after a failed read', async () => {
    let asked = 0
    const rpc = async () => ({ data: asked++ ? 'installation-a' : null, error: null })
    await expect(workerDocumentLeaseKey(rpc)).rejects.toThrow('Could not read the document lease key')
    await workerDocumentLeaseKey(rpc)
    await workerDocumentLeaseKey(rpc)
    expect(asked).toBe(2)
  })

  it('answers the text while it is what was signed, from where a resumed read asks, and 409 once it moved on', async () => {
    const text = 'x'.repeat(600_000) + '尾'
    const lease = { item, sha256: await sha256(text), expires: 1_000 }
    const whole = await documentTextResponse(lease, text, null)
    expect(whole.status).toBe(200)
    expect(new TextDecoder().decode(new Uint8Array(await whole.arrayBuffer()))).toBe(text)
    // gugu 07312838 fileProviders.ts:61 resumes past a 512 KiB chunk it holds with an open-ended range.
    const size = new TextEncoder().encode(text).byteLength
    const resumed = await documentTextResponse(lease, text, 'bytes=524288-')
    expect(resumed.status).toBe(206)
    expect(resumed.headers.get('content-range')).toBe(`bytes 524288-${size - 1}/${size}`)
    expect((await resumed.arrayBuffer()).byteLength).toBe(size - 524288)
    expect((await documentTextResponse(lease, text, `bytes=${size}-`)).status).toBe(416)
    expect((await documentTextResponse(lease, text + '!', null)).status).toBe(409)
    expect((await documentTextResponse(lease, null, null)).status).toBe(404)
  })
})
