// A bot's document stored as an upload of its creator, the way the desktop client stores an agent's file for its owner:
// a staging permit reserved as the creator writing as the bot (chat.attachments_call_for, so every check is the
// creator's own and the bytes count against the creator's quota), the bytes streamed to that staging object, then
// hashed and registered as any staged upload is (registerStaged). The message and its folder file are written after,
// in one transaction, by chat_private.bot_api_send_document (chat.attachment_commit). A refused document's staging
// object is removed here (discard); bot-api lets the rest go ('_release'). Nothing here logs a key or an account.
import type { AttachmentsDeps, Rpc } from '../_shared/attachments-core.ts'
import { forAccount, handleUpload, objectStorage, Refusal, registerStaged } from '../_shared/attachments-core.ts'
import { type AttachmentObjectStorage, ObjectStorageError } from '../_shared/object-storage.ts'
import type { Upload, UploadTarget } from './handler.ts'

export function botUpload(deps: { serviceRpc: Rpc; objects: () => AttachmentObjectStorage; textFiles: AttachmentsDeps['textFiles'] }): Upload {
  const unused = () => { throw new Error('bot-api uploads sign and remove no Storage objects') }
  const base = (): AttachmentsDeps => ({
    textFiles: deps.textFiles, objects: deps.objects(), serviceRpc: deps.serviceRpc, userRpc: deps.serviceRpc,
    fetch: (input, init) => fetch(input, init), storageSignedUrl: unused, storageRemove: unused,
    now: () => new Date(), uuid: () => crypto.randomUUID(), log: () => {},
  })
  const as = (target: UploadTarget) => forAccount(base(), target.account)
  return {
    async reserve(target, file) {
      const permit = await handleUpload(as(target), target.account, {
        size_bytes: file.declaredBytes, as: target.as_user_id, content_type: file.contentType,
      }) as { staging_key: string }
      return permit.staging_key
    },
    async put(key, bytes) {
      try {
        await objectStorage(base()).put(key, bytes)
      } catch (error) {
        if (error instanceof ObjectStorageError && error.status === 413) throw new Refusal(413, 'too_large', 'the document is over the storage limit')
        throw error
      }
    },
    async register(target, key, file) {
      await registerStaged(as(target), target.account, key, file.contentType, file.name)
    },
    async discard(key) {
      await objectStorage(base()).remove(key)
    },
  }
}
