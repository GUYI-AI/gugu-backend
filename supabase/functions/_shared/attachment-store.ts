// Where an edge function signs reads of attachment bytes: Alibaba Cloud OSS + CDN when every OSS variable is set, else
// this project's Storage bucket (attachment-storage-config.ts). The attachments function and bot-api both build the
// store here, so a file row's logical bucket 'oss' means the same physical store for both.
import type { SupabaseClient } from 'npm:@supabase/supabase-js@2.110.9'
import { type BucketReads, ossObjectStorage, supabaseObjectStorage } from './attachment-object-storage.ts'
import type { AttachmentStorageConfig } from './attachment-storage-config.ts'
import { Refusal } from './attachments-core.ts'
import { fileServiceInspector } from './file-inspection.ts'
import type { AttachmentObjectStorage } from './object-storage.ts'
import { ossDirectSigner } from './oss-direct-url.ts'
import { secretKey } from './project-keys.ts'

/** Unset variables read as ''. */
export type Env = (key: string) => string

function publicStorageUrl(signedUrl: string, internalBase: string, env: Env): string {
  const internal = internalBase.replace(/\/$/, '')
  if (!signedUrl.startsWith(internal + '/')) throw new Error('Unexpected storage URL origin')
  const external = (env('GUGU_PUBLIC_SUPABASE_URL') || internal).replace(/\/$/, '')
  return external + signedUrl.slice(internal.length)
}

/** A signed read of a Storage object (bucket, object). `public`: on the origin GUGU_PUBLIC_SUPABASE_URL names, for a link
 * handed to a client. `internal`: on SUPABASE_URL, for bytes this function fetches itself (a self-hosted edge container
 * cannot always reach the installation's public address). */
export function storageSigner(service: { storage: SupabaseClient['storage'] }, url: string, env: Env, origin: 'public' | 'internal') {
  return async (bucket: string, object: string, seconds: number) => {
    // Storage signs the same 60-second capability; any gateway rate policy is independent.
    if (seconds !== 60) {
      throw new Refusal(503, 'not_configured', 'Managed Storage downloads require a 60-second capability')
    }
    const { data, error } = await service.storage.from(bucket).createSignedUrl(object, seconds)
    if (error || !data?.signedUrl) throw new Error('Could not sign a managed Storage download')
    return origin === 'public' ? publicStorageUrl(data.signedUrl, url, env) : data.signedUrl
  }
}

/** The object store behind bucket 'oss' rows. */
export function attachmentObjects(storage: AttachmentStorageConfig, config: {
  url: string; env: Env; signStorage: ReturnType<typeof storageSigner>; bucketReads: BucketReads
}): AttachmentObjectStorage {
  const { url, env, signStorage, bucketReads } = config
  return storage.kind === 'oss'
    ? ossObjectStorage({ oss: storage.oss, cdn: storage.cdn, directSign: ossDirectSigner(storage.oss), fetch: (input, init) => fetch(input, init),
      bucketReads,
      inspector: fileServiceInspector({ url: env('GUGU_FILES_INSPECT_URL'), secret: env('GUGU_FILES_INSPECT_SECRET'), fetch: (input, init) => fetch(input, init) }) })
    : supabaseObjectStorage({
      url, serviceKey: secretKey(env), bucket: storage.bucket,
      fetch: (input, init) => fetch(input, init),
      publicUrl: env('GUGU_PUBLIC_SUPABASE_URL') || url,
      signDownload: (key, seconds) => signStorage(storage.bucket, key, seconds),
      bucketReads,
    })
}
