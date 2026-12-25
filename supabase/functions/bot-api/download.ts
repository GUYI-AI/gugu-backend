// The member's file read (file-transfer-core), made for a bot (files.ts): the attachments function's stores, signature
// and download rate (attachment-store.ts, signTransferDownload), its document service and its capability rule
// (document-service.ts). The differences are the bot's: its database calls are chat.bot_api_call '_file_call' as the
// bot; the document service is read with the service key as the bot (services/files: a service-keyed read as the agent
// it names); and Storage links are signed on SUPABASE_URL ('internal'), as bot-api fetches them itself and a
// self-hosted edge container may not reach GUGU_PUBLIC_SUPABASE_URL. Bucket 'oss' is the attachments store (OSS, or
// this project's attachments bucket), never a Storage bucket named 'oss'.
import type { SupabaseClient } from 'npm:@supabase/supabase-js@2.110.9'
import type { BucketReads } from '../_shared/attachment-object-storage.ts'
import { attachmentStorageConfig } from '../_shared/attachment-storage-config.ts'
import { attachmentObjects, type Env, storageSigner } from '../_shared/attachment-store.ts'
import type { FileReadDeps, Rpc } from '../_shared/attachments-core.ts'
import { documentNowVia, documentsAsInstalled, filesServiceUrl, legacyDocumentLinkVia } from '../_shared/document-service.ts'
import { type BotFiles, botFileRpc } from './files.ts'

export function botFiles(deps: {
  service: { storage: SupabaseClient['storage'] }; serviceRpc: Rpc; url: string; env: Env; bucketReads: BucketReads
  fetch: (url: string) => Promise<Response>; capabilities: () => Promise<{ data: unknown; error: unknown }>
}): BotFiles {
  const { service, serviceRpc, url, env, bucketReads } = deps
  return async (token, bot) => {
    const signStorage = storageSigner(service, url, env, 'internal')
    const read: FileReadDeps = {
      userRpc: botFileRpc(serviceRpc, token), serviceRpc, storageSignedUrl: signStorage,
      objects: attachmentObjects(attachmentStorageConfig(env), { url, env, signStorage, bucketReads }),
      fetch: (input) => deps.fetch(input),
      documentNow: documentNowVia(filesServiceUrl((key) => key === 'SUPABASE_URL' ? url : env(key)),
        `Bearer ${env('SUPABASE_SERVICE_ROLE_KEY')}`, bot),
      legacyDocumentLink: legacyDocumentLinkVia((key) => key === 'SUPABASE_URL' ? url : env(key), serviceRpc),
    }
    await documentsAsInstalled(read, deps.capabilities)
    return read
  }
}
