import { expect, it, vi } from 'vitest'
import { handleGc, type AttachmentsDeps } from '../../../supabase/functions/_shared/attachments-core'
import { configureAttachmentGc } from '../../../supabase/functions/_shared/attachment-gc-config'
import { ObjectStorageError } from '../../../supabase/functions/_shared/object-storage.ts'

const token = '11111111-1111-4111-8111-111111111111'
function fixture(acquired = true, count = 5, collect?: boolean) {
  let active = 0, maxActive = 0
  const remove = vi.fn(async () => { maxActive = Math.max(maxActive, ++active); await Promise.resolve(); active-- })
  const serviceRpc = vi.fn<AttachmentsDeps['serviceRpc']>(async fn => ({ data:
    fn === 'file_blob_gc_run_begin' ? { acquired, token, batch_limit: 5, concurrency: 1, ...(collect === undefined ? {} : { collect }) } :
    fn === 'file_blob_gc_run_renew' || fn === 'file_blob_gc_run_end' ? true :
    fn === 'file_blob_gc_run_claim' ? Array.from({ length: count }, (_, n) => ({ blob_id: String(n), claim_token: String(n),
      bucket_id: 'workspace', object_name: 'object/' + n, content_type: 'application/pdf' })) : null, error: null }))
  const deps = { serviceRpc, storageRemove: remove, objects: {}, now: () => new Date('2026-11-14T00:00:00Z'), log: vi.fn() } as unknown as AttachmentsDeps
  return { deps, serviceRpc, remove, maxActive: () => maxActive }
}
it('keeps the kick entry and staging cleanup closed when no consumer is admitted', async () => {
  const f = fixture(false), staging = vi.fn()
  expect(await handleGc(f.deps, 'kick', staging)).toEqual({ claimed: 0, deleted: 0, failed: 0 })
  expect(f.serviceRpc.mock.calls.map(([fn]) => fn)).toEqual(['file_blob_gc_run_begin'])
  expect(f.remove).not.toHaveBeenCalled(); expect(staging).not.toHaveBeenCalled()
})
it('uses the database-owned bound and deletes sequentially under one consumer token', async () => {
  const f = fixture(), staging = vi.fn()
  expect(await handleGc(f.deps, 'kick', staging)).toEqual({ claimed: 5, deleted: 5, failed: 0 })
  expect(f.serviceRpc).toHaveBeenCalledWith('file_blob_gc_run_claim', { p_token: token })
  expect(f.remove).toHaveBeenCalledTimes(5); expect(f.maxActive()).toBe(1)
  expect(staging).not.toHaveBeenCalled()
  // The run's own last call releases its lease.
  expect(f.serviceRpc.mock.calls.at(-1)).toEqual(['file_blob_gc_run_end', { p_token: token }])
})
it('with collection off, expires and claims no blob but still cleans copies and expired uploads in the whole budget', async () => {
  const f = fixture(true, 5, false), rpc = f.deps.serviceRpc, staging = vi.fn()
  const abandon = vi.fn(), parts = vi.fn(async (fn: string, args: Record<string, unknown>) => fn === 'file_managed_upload_parts_claim'
    ? { data: [{ staging_key: 'staging/a', account_id: 'account', upload_id: 'U1' }], error: null } : rpc(fn, args))
  f.deps.objects = { parts: { abandon } } as unknown as NonNullable<AttachmentsDeps['objects']>
  f.deps.serviceRpc = parts
  expect(await handleGc(f.deps, 'kick', staging)).toEqual({ claimed: 0, deleted: 0, failed: 0 })
  const called = parts.mock.calls.map(([fn]) => fn)
  for (const fn of ['file_transfer_expire', 'file_blob_gc_run_claim']) expect(called).not.toContain(fn)
  expect(f.remove).not.toHaveBeenCalled()
  expect(parts).toHaveBeenCalledWith('file_managed_upload_parts_claim', { p_limit: 5 })
  expect(abandon).toHaveBeenCalledOnce()
  expect(parts).toHaveBeenCalledWith('file_upload_cleanup_claim', expect.objectContaining({ p_limit: 4 }))
  expect(called.at(-1)).toBe('file_blob_gc_run_end')
  // Collection on (or a database from before the flag): expiry and the blob claim run as before.
  for (const collect of [true, undefined]) {
    const on = fixture(true, 5, collect)
    expect(await handleGc(on.deps, 'kick')).toEqual({ claimed: 5, deleted: 5, failed: 0 })
    expect(on.serviceRpc.mock.calls.map(([fn]) => fn)).toEqual(expect.arrayContaining(['file_transfer_expire', 'file_blob_gc_run_claim']))
    expect(on.serviceRpc.mock.calls.map(([fn]) => fn)).not.toContain('file_temporary_expire')
  }
})
it('refuses an oversized server claim before any object deletion', async () => {
  const f = fixture(true, 6)
  await expect(handleGc(f.deps)).rejects.toMatchObject({ status: 503 })
  expect(f.remove).not.toHaveBeenCalled()
  // The run's own last call releases its lease.
  expect(f.serviceRpc.mock.calls.at(-1)).toEqual(['file_blob_gc_run_end', { p_token: token }])
})
it('counts expired multipart uploads in the same five-candidate budget as blobs and staging', async () => {
  const f = fixture(true, 2), rpc = f.deps.serviceRpc, staging = vi.fn()
  let active = 0, peak = 0
  const abandon = vi.fn(async () => { peak = Math.max(peak, ++active); await Promise.resolve(); active-- })
  f.deps.objects = { parts: { abandon } } as unknown as NonNullable<AttachmentsDeps['objects']>
  const claim = vi.fn(async (fn: string, args: Record<string, unknown>) => fn === 'file_managed_upload_parts_claim'
    ? { data: Array.from({ length: 3 }, (_, n) => ({ staging_key: 'staging/' + n, account_id: 'account', upload_id: String(n) })), error: null }
    : rpc(fn, args))
  f.deps.serviceRpc = claim
  await handleGc(f.deps, 'kick', staging)
  expect(claim).toHaveBeenCalledWith('file_managed_upload_parts_claim', { p_limit: 3 })
  expect(abandon).toHaveBeenCalledTimes(3)
  expect(peak).toBe(1)
  expect(staging).not.toHaveBeenCalled()
})
it('refuses an oversized multipart claim before abandoning any multipart upload', async () => {
  const f = fixture(true, 2), rpc = f.deps.serviceRpc, abandon = vi.fn()
  f.deps.objects = { parts: { abandon } } as unknown as NonNullable<AttachmentsDeps['objects']>
  f.deps.serviceRpc = async (fn, args) => fn === 'file_managed_upload_parts_claim'
    ? { data: Array.from({ length: 4 }, () => ({})), error: null } : rpc(fn, args)
  await expect(handleGc(f.deps)).rejects.toMatchObject({ status: 503 })
  expect(abandon).not.toHaveBeenCalled()
})
it('shares the remaining budget with staging and stops when the consumer is revoked', async () => {
  const f = fixture(true, 2), staging = vi.fn(async (remaining: number, guard: () => Promise<void>) => {
    expect(remaining).toBe(3); await guard()
  })
  await handleGc(f.deps, 'kick', staging)
  expect(staging).toHaveBeenCalledOnce()
  const g = fixture(), rpc = g.deps.serviceRpc
  g.deps.serviceRpc = (fn, args) => fn === 'file_blob_gc_run_renew' ? Promise.resolve({ data: false, error: null }) : rpc(fn, args)
  await expect(handleGc(g.deps, 'kick')).rejects.toMatchObject({ status: 503 })
  expect(g.remove).not.toHaveBeenCalled()
})
it('configures only the server URL and capability, rejecting omitted or invalid controls', async () => {
  const rpc = vi.fn<AttachmentsDeps['serviceRpc']>(async () => ({ data: { configured: true }, error: null }))
  await configureAttachmentGc(rpc, 'http://kong:8000/', 'synthetic-service-capability', {
    enabled: false, batch_limit: 5, endpoint: 'https://foreign.invalid', p_key: 'foreign', limit: 500,
  })
  expect(rpc).toHaveBeenCalledExactlyOnceWith('configure_file_blob_gc', {
    p_endpoint: 'http://kong:8000/functions/v1/attachments/gc', p_key: 'synthetic-service-capability', p_enabled: false, p_batch_limit: 5,
  })
  for (const body of [{}, { enabled: 'false', batch_limit: 5 }, { enabled: false, batch_limit: 500 }]) {
    await expect(configureAttachmentGc(rpc, 'http://kong:8000', 'synthetic', body)).rejects.toMatchObject({ status: 400 })
  }
  rpc.mockResolvedValue({ data: null, error: { message: 'sensitive-fixture-canary' } })
  await expect(configureAttachmentGc(rpc, 'http://kong:8000', 'synthetic', { enabled: false, batch_limit: 5 }))
    .rejects.toMatchObject({ message: 'Attachment GC configuration failed' })
})
it('retries a failed release once and logs only when both attempts fail', async () => {
  for (const failures of [1, 2]) {
    const f = fixture(true, 1)
    let left = failures
    const base = f.serviceRpc.getMockImplementation()!
    f.serviceRpc.mockImplementation(async (fn, args) => {
      if (fn === 'file_blob_gc_run_end' && left-- > 0) return { data: null, error: { message: 'release failed' } }
      return base(fn, args)
    })
    await handleGc(f.deps, 'kick')
    const ends = f.serviceRpc.mock.calls.filter(([fn]) => fn === 'file_blob_gc_run_end')
    expect(ends).toEqual([['file_blob_gc_run_end', { p_token: token }], ['file_blob_gc_run_end', { p_token: token }]])
    const logged = (f.deps.log as ReturnType<typeof vi.fn>).mock.calls.map(([stage]) => stage)
    expect(logged.includes('gc_release_failed')).toBe(failures === 2)
  }
})

it.each([
  { phase: 'multipart abandon', claim: 'file_managed_upload_parts_claim', stage: 'gc_abandon_failed', key: `staging/${token}/${token}`, code: 'AccessDenied' },
  { phase: 'copy cleanup', claim: 'file_upload_cleanup_claim', stage: 'gc_copy_cleanup_failed', key: `direct/${token}/${token}`, code: 'AccessDenied' },
  { phase: 'unsafe metadata', claim: 'file_upload_cleanup_claim', stage: 'gc_copy_cleanup_failed', key: `staging/fixture-private/${token}`, code: 'https://example.invalid/signed?token=fixture' },
])('keeps only safe storage diagnostics for $phase', async ({ claim, stage, key, code }) => {
  const f = fixture(true, 0, false), rpc = f.serviceRpc.getMockImplementation()!
  const error = new ObjectStorageError(403, code, 'fixture-private provider text with signed link')
  const fail = vi.fn(async () => { throw error })
  f.deps.objects = { parts: { abandon: fail }, remove: fail } as unknown as AttachmentsDeps['objects']
  f.serviceRpc.mockImplementation((fn, args) => fn === claim ? Promise.resolve({ data: [
    { staging_key: key, account_id: token, upload_id: 'fixture-upload', kind: 'orphaned', copy_key: 'fixture-copy' },
  ], error: null }) : rpc(fn, args))

  expect(await handleGc(f.deps)).toEqual({ claimed: 0, deleted: 0, failed: 0 })
  expect(fail).toHaveBeenCalledOnce()
  expect(f.deps.log).toHaveBeenCalledWith(stage, {
    storage_status: 403, ...(code === 'AccessDenied' ? { storage_code: code, key } : {}),
  })
  expect(f.serviceRpc.mock.calls.map(([fn]) => fn)).not.toContain('file_blob_gc_fail')
  expect(f.serviceRpc.mock.calls.at(-1)?.[0]).toBe('file_blob_gc_run_end')
})
