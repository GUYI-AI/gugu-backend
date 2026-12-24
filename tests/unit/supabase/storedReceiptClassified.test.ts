// Design I12: bytes this account already stores get a receipt, not an upload; placing or sending them
// classifies the receipt's bytes with the same classifier an upload goes through, so the same name and bytes are the same
// kind of file. A declared send (the desktop's: message first, bytes after) is classified before its commit too.
import { describe, expect, it, vi } from 'vitest'
import { type AttachmentsDeps, handleCommit, handleCommitRequest, handleFinish, handlePlace } from '../../../supabase/functions/_shared/attachments-core'
import { WORKSPACE_TEXT_MAX_BYTES, workspaceUploadKind } from '../../../supabase/functions/_shared/document-import-core'

const USER = '11111111-1111-4111-8111-111111111111'
const KEY = `direct/${USER}/22222222-2222-4222-8222-222222222222`

function deps(bytes: Uint8Array, receipt: Record<string, unknown> | null = { object_name: `u/${USER}/${'ab'.repeat(32)}`, size_bytes: bytes.byteLength, document: false }) {
  const recorded: Record<string, unknown>[] = [], order: string[] = [], settles: Record<string, unknown>[] = []
  const head = vi.fn(async (_key: string, n: number) => ({ size: bytes.byteLength, head: bytes.subarray(0, n) }))
  const d = {
    userRpc: async (fn: string, args: Record<string, unknown>) => {
      if (fn === 'file_managed_upload_scope') return { data: null, error: null }
      if (fn === 'file_place_as') return { data: [{ id: 'i1', version: 1, path: args.p_file_name }], error: null }
      if (fn === 'file_storage_mark_as') return { data: 1, error: null }
      if (fn === 'attachment_declare') { order.push(fn); return { data: 'b1', error: null } }
      if (fn === 'attachment_send') { order.push(fn); return { data: [{ id: 'm1', file_version: 1 }], error: null } }
      return { data: null, error: { message: `no fake for ${fn}` } }
    },
    serviceRpc: async (fn: string, args: Record<string, unknown>) => {
      // A stored direct key has no reservation (the database's own answer for it).
      if (fn === 'file_managed_upload_for') return { data: null, error: { message: 'no permit', hint: 'file_transfer_denied' } }
      if (fn === 'file_stored_receipt') return { data: receipt, error: null }
      if (fn === 'file_stored_receipt_document') { recorded.push(args); order.push(fn); return { data: true, error: null } }
      if (fn === 'file_blob_settle') { order.push(fn); settles.push(args); return { data: { status: 'ready', blob_id: 'b1', created: false }, error: null } }
      return { data: null, error: { message: `no fake for ${fn}` } }
    },
    objects: { head },
    textFiles: { maxBytes: WORKSPACE_TEXT_MAX_BYTES, classify: workspaceUploadKind },
    log: () => {},
  } as unknown as AttachmentsDeps
  return { d, recorded, head, order, settles }
}
const send = (d: AttachmentsDeps, file_name: string, content_type: string, bytes: number) =>
  handleCommit(d, USER, { staging_key: KEY, message_id: 'm1', chat_id: 'c1', sender_user_id: USER, file_name, content_type,
    sha256: 'ab'.repeat(32), size_bytes: bytes })
const place = (d: AttachmentsDeps, file_name: string, content_type: string) =>
  handlePlace(d, USER, { staging_key: KEY, chat_id: 'c1', file_name, content_type })

describe('a stored receipt is classified as an upload is', () => {
  it('a .md whose bytes are already stored records its text projection, as an inspected upload does', async () => {
    const text = '# notes\n\nsame bytes again\n'
    const { d, recorded } = deps(new TextEncoder().encode(text))
    expect(await place(d, 'notes.md', 'text/markdown')).toMatchObject({ id: 'i1' })
    expect(recorded).toEqual([{ p_key: KEY, p_user: USER, p_document: { text, content_type: 'text/markdown' } }])
  })
  it('the same bytes under a name and type that are not text stay a stored file', async () => {
    const { d, recorded } = deps(new TextEncoder().encode('# notes\n'))
    await place(d, 'notes.bin', 'application/octet-stream')
    expect(recorded).toEqual([])
  })
  it('a receipt over the live-text limit is a stored file by the classifier\'s rule, and is not read', async () => {
    const big = new Uint8Array(8)
    const { d, recorded, head } = deps(big, { object_name: 'u/x', size_bytes: WORKSPACE_TEXT_MAX_BYTES + 1, document: false })
    await place(d, 'huge.md', 'text/markdown')
    expect(head).not.toHaveBeenCalled(); expect(recorded).toEqual([])
  })
  it('a receipt that already has its projection is left as it is', async () => {
    const { d, recorded, head } = deps(new TextEncoder().encode('# x'), { object_name: 'u/x', size_bytes: 3, document: true })
    await place(d, 'x.md', 'text/markdown')
    expect(head).not.toHaveBeenCalled(); expect(recorded).toEqual([])
  })
  it('a declared send of stored bytes records the projection before its commit, which makes the file a document', async () => {
    const text = '# notes\n\nsent again\n'
    const { d, recorded, order } = deps(new TextEncoder().encode(text))
    expect(await send(d, 'notes.md', 'text/markdown', text.length)).toMatchObject({ id: 'm1' })
    expect(recorded).toEqual([{ p_key: KEY, p_user: USER, p_document: { text, content_type: 'text/markdown' } }])
    expect(order).toEqual(['file_stored_receipt_document', 'attachment_declare', 'attachment_send'])
  })
  it('a declaration finished under a stored key it resumed with: classified first, then settled by the receipt', async () => {
    const text = '# notes\n\nresumed\n', pending = `staging/${USER}/33333333-3333-4333-8333-333333333333`
    const { d, recorded, order, settles } = deps(new TextEncoder().encode(text))
    expect(await handleFinish(d, USER, { staging_key: pending, upload_key: KEY, file_name: 'notes.md', content_type: 'text/markdown' }))
      .toEqual({ status: 'ready' })
    expect(recorded).toEqual([{ p_key: KEY, p_user: USER, p_document: { text, content_type: 'text/markdown' } }])
    expect(order).toEqual(['file_stored_receipt_document', 'file_blob_settle'])
    expect(settles[0]).toMatchObject({ p_pending_key: pending, p_upload_key: KEY, p_sha256: null })
  })
  it('a declared send under a key with no stored receipt (a permit) reads nothing', async () => {
    const { d, recorded, head } = deps(new TextEncoder().encode('# x'), null)
    await send(d, 'x.md', 'text/markdown', 3)
    expect(head).not.toHaveBeenCalled(); expect(recorded).toEqual([])
  })
})

// The commit's rows as the database writes them: a stored receipt with a text projection becomes a live document (no bytes,
// no cloud copy to mark: file_storage_mark_as refuses it, file_storage_no_cloud_copy); anything else stays a stored file.
// A replay of the same key answers the row already written.
function world() {
  const receipts = new Map<string, { bytes: Uint8Array; document: boolean; message?: Record<string, unknown> }>()
  const items = new Map<string, string>(), marks: unknown[] = []
  const d = {
    userRpc: async (fn: string, args: Record<string, unknown>) => {
      if (fn === 'file_managed_upload_scope' || fn === 'attachment_declare') return { data: null, error: null }
      if (fn === 'attachment_send') {
        const rows = (args.p_files as Record<string, unknown>[]).map(file => {
          const receipt = receipts.get(file.p_staging_key as string)!
          if (!receipt.message) {
            const item = `item-${items.size + 1}`
            items.set(item, receipt.document && !file.p_is_whisper ? 'document' : 'file')
            receipt.message = file.p_is_whisper ? { id: file.p_message_id, file_item_id: null, file_blob_id: 'b' }
              : { id: file.p_message_id, file_item_id: item, file_blob_id: null }
          }
          return receipt.message
        })
        return { data: rows, error: null }
      }
      if (fn === 'workspace_get_as') return { data: [{ kind: items.get(args.p_item_id as string) }], error: null }
      if (fn === 'file_storage_mark_as') {
        const [ref] = args.p_refs as { message_id: string }[]
        const message = [...receipts.values()].find(r => r.message?.id === ref!.message_id)!.message!
        if (message.file_item_id && items.get(message.file_item_id as string) === 'document') {
          return { data: null, error: { message: 'no cloud copy', hint: 'file_storage_no_cloud_copy' } }
        }
        marks.push(ref); return { data: 1, error: null }
      }
      return { data: null, error: { message: `no fake for ${fn}` } }
    },
    serviceRpc: async (fn: string, args: Record<string, unknown>) => {
      const receipt = receipts.get(args.p_key as string)
      if (fn === 'file_managed_upload_for') return { data: null, error: { message: 'no permit', hint: 'file_transfer_denied' } }
      if (fn === 'file_stored_receipt') return { data: receipt && !receipt.message
        ? { object_name: `u/${args.p_key}`, size_bytes: receipt.bytes.byteLength, document: receipt.document } : null, error: null }
      if (fn === 'file_stored_receipt_document') { receipt!.document = true; return { data: true, error: null } }
      return { data: null, error: { message: `no fake for ${fn}` } }
    },
    objects: { head: async (key: string, n: number) => {
      const bytes = receipts.get(key.slice(2))!.bytes
      return { size: bytes.byteLength, head: bytes.subarray(0, n) }
    } },
    textFiles: { maxBytes: WORKSPACE_TEXT_MAX_BYTES, classify: workspaceUploadKind },
    log: () => {},
  } as unknown as AttachmentsDeps
  const stored = (text: string) => {
    const key = `direct/${USER}/${crypto.randomUUID()}`
    receipts.set(key, { bytes: new TextEncoder().encode(text), document: false })
    return key
  }
  return { d, stored, marks }
}
const body = (staging_key: string, file_name: string, keep: string | null, extra: Record<string, unknown> = {}) => ({
  staging_key, message_id: crypto.randomUUID(), chat_id: 'c1', sender_user_id: USER, file_name,
  content_type: file_name.endsWith('.md') ? 'text/markdown' : 'application/octet-stream', sha256: 'ab'.repeat(32), size_bytes: 8,
  ...(keep ? { keep } : {}), ...extra,
})

describe('a declared re-send with a retention choice', () => {
  it.each(['temporary', 'permanent'])('keep %s: the document it becomes has no copy to mark, and the send succeeds, replayed too', async keep => {
    const { d, stored, marks } = world()
    const send = body(stored('# notes\n'), 'notes.md', keep)
    expect(await handleCommit(d, USER, send)).toMatchObject({ id: send.message_id, file_item_id: 'item-1' })
    expect(await handleCommit(d, USER, send), 'the same key again').toMatchObject({ id: send.message_id })
    expect(marks).toEqual([])
  })
  it('stored bytes that are not text stay a file and are marked as before', async () => {
    const { d, stored, marks } = world()
    const send = body(stored('\u0000\u0001binary'), 'data.bin', 'permanent')
    await handleCommit(d, USER, send)
    expect(marks).toEqual([{ message_id: send.message_id }])
  })
  it('a whisper keeps its own bytes and is marked', async () => {
    const { d, stored, marks } = world()
    const send = body(stored('# notes\n'), 'notes.md', 'temporary', { is_whisper: true, to_user_ids: ['u2'] })
    await handleCommit(d, USER, send)
    expect(marks).toEqual([{ message_id: send.message_id }])
  })
  it('a batch of a document and a stored file: only the file is marked', async () => {
    const { d, stored, marks } = world()
    const doc = body(stored('# notes\n'), 'notes.md', 'permanent'), bin = body(stored('\u0000\u0002binary'), 'data.bin', 'permanent')
    const { messages } = await handleCommitRequest(d, USER, { files: [doc, bin] }) as { messages: { id: string }[] }
    expect(messages.map(m => m.id)).toEqual([doc.message_id, bin.message_id])
    expect(marks).toEqual([{ message_id: bin.message_id }])
  })
})

