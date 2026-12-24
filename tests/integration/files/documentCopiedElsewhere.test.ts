// One file = one object (20261203000000): a text document sent or forwarded is the document. In its own chat a message is
// about the document itself; in another chat it is a new document there holding the text the sender reads now (the database
// asks for it once: attachment_snapshot_text_needed, DETAIL the document), with the same read_only.
import { createClient } from '@supabase/supabase-js'
import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { Fixture } from './support.ts'

let fx: Fixture, user: string, group: string, other: string, third: string
const api = process.env.GUGU_INTEGRATION_SUPABASE_URL ?? ''
const anon = process.env.VITE_SUPABASE_ANON_KEY ?? ''
const admin = createClient(api, process.env.GUGU_INTEGRATION_SERVICE_ROLE_KEY ?? '', { auth: { autoRefreshToken: false, persistSession: false } })
let caller: ReturnType<typeof createClient>
beforeAll(async () => {
  if (!['127.0.0.1', 'localhost', '[::1]'].includes(new URL(api).hostname)) throw Error('Owned loopback only')
  const email = `${randomUUID()}@document-copied.invalid`, password = randomUUID()
  const created = await admin.auth.admin.createUser({ email, password, email_confirm: true })
  if (created.error) throw created.error
  user = created.data.user!.id
  caller = createClient(api, anon, { db: { schema: 'chat' }, auth: { autoRefreshToken: false, persistSession: false } })
  const login = await caller.auth.signInWithPassword({ email, password })
  if (login.error) throw login.error
  fx = new Fixture(); await fx.connect()
  group = await fx.group(user, []); other = await fx.group(user, []); third = await fx.group(user, [])
})
afterAll(async () => {
  await fx?.cleanup()
  if (user) { const removed = await admin.auth.admin.deleteUser(user); if (removed.error) throw removed.error }
})

const q = async (sql: string, args: unknown[] = []) => (await fx.admin.query(sql, args)).rows
async function document(text: string, readOnly = false) {
  const made = await caller.rpc('workspace_create_document_as', { p_chat_id: group, p_as_user_id: user, p_title: `${randomUUID()}.md`, p_content: text, p_read_only: readOnly })
  expect(made.error).toBeNull()
  return (made.data as { id: string }[])[0].id
}
const fileOf = async (message: string) => (await q(
  'SELECT w.id, w.chat_id, w.kind, w.inline_text, w.blob_id, w.read_only, m.file_version FROM chat.messages m JOIN chat.workspace_items w ON w.id=m.file_item_id WHERE m.id=$1',
  [message]))[0]

describe('a text document sent or forwarded is the document (one file = one object)', () => {
  it('in its own chat the message is about the document itself; later edits are what it shows', async () => {
    const item = await document('# here')
    const message = randomUUID()
    const shared = await caller.rpc('attachment_share', { p_item_id: item, p_message_id: message, p_chat_id: group, p_sender_user_id: user })
    expect(shared.error).toBeNull()
    expect(await fileOf(message)).toMatchObject({ id: item, file_version: 1 })
    await q("UPDATE chat.workspace_items SET inline_text='# edited after' WHERE id=$1", [item])
    expect(await fileOf(message)).toMatchObject({ id: item, inline_text: '# edited after', file_version: 1 })
  })

  it('in another chat it is a new document holding the text the sender gives when asked; a forward of that is another', async () => {
    const text = `# copied ${randomUUID()}\r\nwith a second line`, item = await document(text)
    const share = (message: string, extra: Record<string, unknown> = {}) => caller.rpc('attachment_share', {
      p_item_id: item, p_message_id: message, p_chat_id: other, p_sender_user_id: user, ...extra })
    const message = randomUUID()
    expect((await share(message)).error).toMatchObject({ hint: 'attachment_snapshot_text_needed', details: item })
    expect((await share(message, { p_text: text })).error).toBeNull()
    const placed = await fileOf(message)
    expect(placed).toMatchObject({ chat_id: other, kind: 'document', inline_text: text, blob_id: null, read_only: false, file_version: 1 })
    expect(placed.id).not.toBe(item)

    const forward = (id: string, extra: Record<string, unknown> = {}) => caller.rpc('attachment_forward', {
      p_source_message_id: message, p_message_id: id, p_chat_id: third, p_sender_user_id: user, ...extra })
    const forwarded = randomUUID()
    expect((await forward(forwarded)).error).toMatchObject({ hint: 'attachment_snapshot_text_needed', details: placed.id })
    expect((await forward(forwarded, { p_text: text })).error).toBeNull()
    expect(await fileOf(forwarded)).toMatchObject({ chat_id: third, kind: 'document', inline_text: text, read_only: false })
  })

  it('a read-only document stays read-only wherever it goes; a read-only send of a writable one in its chat is a read-only copy', async () => {
    const fixed = await document('# fixed', true), message = randomUUID()
    expect((await caller.rpc('attachment_share', { p_item_id: fixed, p_message_id: message, p_chat_id: other, p_sender_user_id: user, p_text: '# fixed' })).error).toBeNull()
    expect(await fileOf(message)).toMatchObject({ chat_id: other, inline_text: '# fixed', read_only: true })

    const writable = await document('# writable'), sent = randomUUID()
    expect((await caller.rpc('attachment_share', { p_item_id: writable, p_message_id: sent, p_chat_id: group, p_sender_user_id: user,
      p_text: '# writable', p_read_only: true })).error).toBeNull()
    const copy = await fileOf(sent)
    expect(copy).toMatchObject({ chat_id: group, kind: 'document', inline_text: '# writable', read_only: true })
    expect(copy.id).not.toBe(writable)
    expect((await q('SELECT read_only FROM chat.workspace_items WHERE id=$1', [writable]))[0].read_only).toBe(false)
  })
})
