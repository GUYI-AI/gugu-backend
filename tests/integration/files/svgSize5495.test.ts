import { createClient } from '@supabase/supabase-js'
import { createHash, randomUUID } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { handleCommit, handleFinish, type AttachmentsDeps } from '../../../supabase/functions/_shared/attachments-core'
import { type AttachmentObjectStorage } from '../../../supabase/functions/_shared/object-storage'
import { WORKSPACE_TEXT_MAX_BYTES, workspaceUploadKind } from '../../../supabase/functions/_shared/document-import-core'
import { Fixture } from './support'

// gugu#5495: an SVG with only a viewBox has no size of its own, and a reader that gets no size draws it 0×0. Its sender
// may declare none (clients before gugu#5495 measured no SVG): the size its bytes state is what every reader gets.
// Only storage is fake; declaration, settling, the message and the reader's resolve use the real installed DB.
const api = process.env.GUGU_INTEGRATION_SUPABASE_URL ?? ''
const admin = createClient(api, process.env.GUGU_INTEGRATION_SERVICE_ROLE_KEY ?? '', {
  db: { schema: 'chat' }, auth: { autoRefreshToken: false, persistSession: false },
})
const users: string[] = []
let fx: Fixture, group: string, oldLimits: unknown
async function member() {
  const email = `${randomUUID()}@svg5495.invalid`, password = randomUUID()
  const created = await admin.auth.admin.createUser({ email, password, email_confirm: true })
  if (created.error) throw created.error
  users.push(created.data.user!.id)
  const client = createClient(api, process.env.VITE_SUPABASE_ANON_KEY ?? '', { db: { schema: 'chat' }, auth: { autoRefreshToken: false, persistSession: false } })
  const login = await client.auth.signInWithPassword({ email, password })
  if (login.error) throw login.error
  return { id: created.data.user!.id, client }
}
let sender: Awaited<ReturnType<typeof member>>, reader: Awaited<ReturnType<typeof member>>
beforeAll(async () => {
  if (!['127.0.0.1', 'localhost', '[::1]'].includes(new URL(api).hostname)) throw Error('Owned loopback only')
  fx = new Fixture(); await fx.connect()
  oldLimits = (await fx.admin.query("SELECT settings FROM chat.file_transfer_limits WHERE scope='global' AND scope_id='*'")).rows[0]?.settings
  sender = await member(); reader = await member()
  group = await fx.group(sender.id, [reader.id])
  const usage = Number((await fx.admin.query("SELECT chat.file_transfer_usage('upload','global','*') AS n")).rows[0].n)
  await fx.admin.query("INSERT INTO chat.file_transfer_limits(scope,scope_id,settings) VALUES('global','*',$1) ON CONFLICT(scope,scope_id) DO UPDATE SET settings=EXCLUDED.settings", [{
    inventory_ready: true, storage_global_bytes: usage + 1000000, storage_account_bytes: 1000000, storage_group_bytes: 1000000,
    download_global_bytes: 1000000, download_account_bytes: 1000000, download_group_bytes: 1000000,
    file_max_bytes: 10000, upload_permit_seconds: 120, upload_edge_seconds: 400, upload_sign_seconds: 900,
    upload_inflight_seconds: 600, sign_window_seconds: 60, sign_account_count: 100, sign_group_count: 100,
  }])
})
afterAll(async () => {
  try {
    const blobs = (await fx.admin.query('SELECT blob_id FROM chat.file_blob_uploads WHERE uploader::text=ANY($1::text[])', [users])).rows.map(row => row.blob_id)
    const reservations = (await fx.admin.query('SELECT reservation_id FROM chat.file_transfer_uploads WHERE account_id::text=ANY($1::text[])', [users])).rows.map(row => row.reservation_id)
    if (group) await fx.admin.query('DELETE FROM chat.chats WHERE id=$1', [group])
    await fx.admin.query('DELETE FROM chat.file_blob_uploads WHERE uploader::text=ANY($1::text[])', [users])
    await fx.admin.query('DELETE FROM chat.file_transfer_uploads WHERE account_id::text=ANY($1::text[])', [users])
    await fx.admin.query('DELETE FROM chat.file_transfer_reservations WHERE id=ANY($1::uuid[])', [reservations])
    await fx.admin.query('DELETE FROM chat.file_transfer_storage WHERE blob_id=ANY($1::uuid[])', [blobs])
    await fx.admin.query('DELETE FROM chat.file_blobs WHERE id=ANY($1::uuid[])', [blobs])
    for (const id of users) { const removed = await admin.auth.admin.deleteUser(id); if (removed.error) throw removed.error }
  } finally {
    if (oldLimits === undefined) await fx?.admin.query("DELETE FROM chat.file_transfer_limits WHERE scope='global' AND scope_id='*'")
    else await fx.admin.query("UPDATE chat.file_transfer_limits SET settings=$1 WHERE scope='global' AND scope_id='*'", [oldLimits])
    await fx?.cleanup()
  }
})

describe('an SVG sent with no declared size (gugu#5495)', () => {
  it('reaches another member with the size its root tag states', async () => {
    const bytes = new TextEncoder().encode(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 400 200"><!-- ${randomUUID()} --><rect width="400" height="200"/></svg>`)
    const sha256 = createHash('sha256').update(bytes).digest('hex'), type = 'image/svg+xml'
    const permit = await sender.client.rpc('file_managed_upload_direct_as', { p_id: randomUUID(), p_chat: group, p_as: sender.id, p_bytes: bytes.length, p_content_type: type, p_sha256: sha256 })
    if (permit.error) throw permit.error
    const objects = { async head() { return { size: bytes.length, head: bytes } }, async exists() { return true } } as AttachmentObjectStorage
    const deps: AttachmentsDeps = {
      objects, fetch: async () => { throw Error('Unexpected object network request') },
      textFiles: { maxBytes: WORKSPACE_TEXT_MAX_BYTES, classify: workspaceUploadKind },
      userRpc: async (fn, args) => await sender.client.rpc(fn, args),
      serviceRpc: async (fn, args) => await admin.rpc(fn, args),
      documentReplacement: async () => { throw Error('Unexpected replacement') },
      storageSignedUrl: async () => { throw Error('Unexpected legacy read') }, storageRemove: async () => { throw Error('Unexpected object removal') },
      now: () => new Date(), uuid: randomUUID, log: () => {},
    }
    const message = randomUUID()
    const body = { staging_key: permit.data.staging_key as string, message_id: message, chat_id: group, sender_user_id: sender.id,
      file_name: 'diagram.svg', content_type: type, sha256, size_bytes: bytes.length }
    await handleCommit(deps, sender.id, body)
    await handleFinish(deps, sender.id, body)
    const resolved = await reader.client.rpc('file_resolve_as', { p_ref: { message_id: message }, p_as: reader.id })
    if (resolved.error) throw resolved.error
    expect(resolved.data).toMatchObject({ status: 'ready', content_type: type, width: 400, height: 200 })
  })
})
