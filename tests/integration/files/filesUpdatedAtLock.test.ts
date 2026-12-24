// A replacement names the updated_at it read the file at. The file service stores what editors sent before the
// database compares it (a keystroke not yet stored still refuses a writer that never saw it), and a replacement naming nothing
// is refused. One file = one object (20261203000000): the replaced text is gone, nothing keeps it; a writer naming only a
// version (a client released before) is applied without a lock (@@@legacy-shim); a read-only document refuses every writer.
import { createClient } from '@supabase/supabase-js'
import { createHash, randomUUID } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { Fixture, compactAware, editFile, filesConfig, getFile, machine, openPage, startFiles, waitFor, type Running } from './support.ts'

let fx: Fixture, svc: Running, user: string, token: string, group: string
const api = process.env.GUGU_INTEGRATION_SUPABASE_URL ?? ''
const anon = process.env.VITE_SUPABASE_ANON_KEY ?? ''
const admin = createClient(api, process.env.GUGU_INTEGRATION_SERVICE_ROLE_KEY ?? '', { auth: { autoRefreshToken: false, persistSession: false } })
let caller: ReturnType<typeof createClient>
beforeAll(async () => {
  if (!['127.0.0.1', 'localhost', '[::1]'].includes(new URL(api).hostname)) throw Error('Owned loopback only')
  const email = `${randomUUID()}@updated-at-lock.invalid`, password = randomUUID()
  const created = await admin.auth.admin.createUser({ email, password, email_confirm: true })
  if (created.error) throw created.error
  user = created.data.user!.id
  caller = createClient(api, anon, { db: { schema: 'chat' }, auth: { autoRefreshToken: false, persistSession: false } })
  const login = await caller.auth.signInWithPassword({ email, password })
  if (login.error) throw login.error
  token = login.data.session!.access_token
  fx = new Fixture(); await fx.connect()
  group = await fx.group(user, [])
  // A long debounce: an edit stays unstored unless something stores it now.
  svc = await startFiles(filesConfig(await fx.filesLogin(), `${api}/auth/v1/.well-known/jwks.json`, { compactDrainMs: 300, debounceMs: 20_000, maxDebounceMs: 40_000 }))
})
afterAll(async () => {
  await svc?.close(); await fx?.cleanup()
  if (user) { const removed = await admin.auth.admin.deleteUser(user); if (removed.error) throw removed.error }
})

async function upload(text: string, type = 'text/markdown') {
  const key = `staging/${user}/${randomUUID()}`
  const blob = (await fx.admin.query('SELECT * FROM chat.file_blob_register($1,$2,$3,$4,$5)',
    [user, key, createHash('sha256').update(text).digest('hex'), Buffer.byteLength(text), type])).rows[0].blob_id as string
  await fx.admin.query('UPDATE chat.file_blob_uploads SET document=$2 WHERE staging_key=$1', [key, { text, content_type: type }])
  return { key, blob }
}
async function initial(text = '# original') {
  const item = randomUUID()
  // A text document holds no bytes: its content is its live text.
  await fx.admin.query("INSERT INTO chat.workspace_items(id,chat_id,kind,filename,content_type,size_bytes,inline_text,created_by) VALUES($1,$2,'document','document.md','text/markdown',$3,$4,$5)",
    [item, group, Buffer.byteLength(text), text, user])
  return item
}
// A read-only document, made as a person makes one: read_only is decided here and never after.
async function readOnly(text = '# fixed') {
  const made = await caller.rpc('workspace_create_document_as', { p_chat_id: group, p_as_user_id: user, p_title: 'fixed.md', p_content: text, p_read_only: true })
  expect(made.error).toBeNull()
  const item = (made.data as { id: string }[])[0].id
  expect((await fx.admin.query('SELECT read_only FROM chat.workspace_items WHERE id=$1', [item])).rows[0].read_only).toBe(true)
  return item
}
const stamp = async (item: string) => (await fx.admin.query("SELECT to_json(updated_at)#>>'{}' AS at FROM chat.workspace_items WHERE id=$1", [item])).rows[0].at as string
// What a reader is answered: the stored text and the moment it last changed, as one pair.
async function read(item: string) {
  const { status, body } = await getFile(svc.url, token, item)
  expect(status).toBe(200)
  return body as { text: string; updatedAt: string }
}
async function stage(item: string, key: string, at: string, finish = false) {
  const response = await fetch(`${svc.url}/${item}/replace`, { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ key, expected: null, expected_at: at, finish }) })
  return { status: response.status, body: await response.json() }
}
async function replace(item: string, key: string, at: string) {
  const ready = await stage(item, key, at)
  if (ready.status !== 200) return { ready, error: null }
  try {
    return { ready, ...await caller.rpc('attachment_commit', { p_item_id: item, p_expected_version: null, p_expected_updated_at: at, p_staging_key: key,
      p_chat_id: group, p_sender_user_id: user, p_file_name: 'document.md', p_message_id: randomUUID() }) }
  } finally { await stage(item, key, at, true) }
}
// A writer released before one file = one object: it names the version it read (always 1), never a stamp.
async function legacyStage(item: string, key: string, finish = false) {
  const response = await fetch(`${svc.url}/${item}/replace`, { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ key, expected: 1, finish }) })
  return { status: response.status, body: await response.json() }
}

describe('updated_at is the write lock', () => {
  it('a read stores pending edits first and answers text and updated_at of the same content', async () => {
    const item = await initial()
    const before = await read(item)
    const host = machine(svc.url, token), page = openPage(host, item, 0)
    compactAware(page); await page.synced
    try {
      page.doc.getText('content').insert(0, 'typed ')
      expect(await waitFor(async () => (await read(item)).text === 'typed # original')).toBeGreaterThanOrEqual(0)
      const after = await read(item)
      expect((await fx.row(item))!.inline_text).toBe('typed # original')
      expect(Date.parse(after.updatedAt)).toBeGreaterThan(Date.parse(before.updatedAt))
      // The stamp is opaque to the microsecond: what the database says, not a JavaScript Date.
      expect(after.updatedAt).toBe((await fx.admin.query("SELECT to_json(updated_at)#>>'{}' AS at FROM chat.workspace_items WHERE id=$1", [item])).rows[0].at)
    } finally { page.close(); host.socket.destroy() }
  })

  it('a keystroke not yet stored refuses a writer that read before it, and the keystroke stays', async () => {
    const item = await initial(), { updatedAt } = await read(item), next = await upload('# agent')
    const host = machine(svc.url, token), page = openPage(host, item, 0), seen = compactAware(page)
    await page.synced
    try {
      page.doc.getText('content').insert(0, 'just typed ')
      // The edit reached the file service but the 20 s debounce has not stored it.
      expect(await waitFor(async () => page.text() === 'just typed # original')).toBeGreaterThanOrEqual(0)
      const result = await replace(item, next.key, updatedAt)
      expect(result.ready.status).toBe(409)
      // The refusal says what the file is at now: the stamp a reader is answered for the stored keystroke.
      expect(result.ready.body).toMatchObject({ error: 'version-conflict', current_updated_at: (await read(item)).updatedAt })
      expect((await fx.row(item))!.inline_text).toBe('just typed # original')
      expect((await fx.row(item))!.epoch).toBe(0)
      // Refused inside the swap: the drained editors are told to go on.
      expect(await waitFor(() => seen.resume > 0)).toBeGreaterThanOrEqual(0)
    } finally { page.close(); host.socket.destroy() }
  })

  it('a writer that saw the live text replaces it: the file holds the new text, nothing keeps the replaced one, the next edit goes on', async () => {
    const item = await initial()
    const host = machine(svc.url, token), page = openPage(host, item, 0)
    compactAware(page); await page.synced
    try {
      page.doc.getText('content').insert(0, 'seen ')
      expect(await waitFor(async () => (await read(item)).text === 'seen # original')).toBeGreaterThanOrEqual(0)
      const { updatedAt } = await read(item), next = await upload('# agent')
      const result = await replace(item, next.key, updatedAt)
      expect(result.ready.status).toBe(200); expect(result.error).toBeNull()
      expect(await fx.row(item)).toMatchObject({ inline_text: '# agent', epoch: 1 })
      expect((await fx.admin.query('SELECT version, blob_id FROM chat.workspace_items WHERE id=$1', [item])).rows[0]).toEqual({ version: 1, blob_id: null })
      expect((await read(item)).updatedAt).not.toBe(updatedAt)
      const reopened = openPage(host, item, 1); compactAware(reopened); await reopened.synced
      try {
        reopened.doc.getText('content').insert(0, 'after ')
        expect(await waitFor(async () => (await read(item)).text === 'after # agent')).toBeGreaterThanOrEqual(0)
      } finally { reopened.close() }
    } finally { page.close(); host.socket.destroy() }
  })

  it('a replacement that names neither updated_at nor a version is refused before anything is written', async () => {
    const item = await initial(), next = await upload('# blind')
    await fx.admin.query('BEGIN; SET LOCAL ROLE authenticated')
    try {
      await fx.admin.query("SELECT set_config('request.jwt.claims',$1,true)", [JSON.stringify({ sub: user, role: 'authenticated' })])
      await expect(fx.admin.query('SELECT * FROM chat.file_replace_as($1,$2,$3)', [next.key, item, user]))
        .rejects.toMatchObject({ hint: 'workspace_version_conflict', message: expect.stringContaining('先重新下载再替换') })
    } finally { await fx.admin.query('ROLLBACK') }
    expect((await fx.row(item))!.inline_text).toBe('# original')
  })

  it('@@@legacy-shim: a writer naming only the version it read replaces the text without a lock, even after someone else changed it', async () => {
    const item = await initial(), before = await stamp(item)
    const host = machine(svc.url, token), page = openPage(host, item, 0)
    compactAware(page); await page.synced
    try {
      page.doc.getText('content').insert(0, 'someone typed ')
      expect(await waitFor(async () => (await read(item)).text === 'someone typed # original')).toBeGreaterThanOrEqual(0)
      expect(await stamp(item)).not.toBe(before)
      const next = await upload('# legacy')
      const ready = await legacyStage(item, next.key)
      expect(ready.status).toBe(200)
      try {
        const sent = await caller.rpc('attachment_commit', { p_item_id: item, p_expected_version: 1, p_staging_key: next.key,
          p_chat_id: group, p_sender_user_id: user, p_file_name: 'document.md', p_message_id: randomUUID() })
        expect(sent.error).toBeNull()
        expect((sent.data as { file_version: number }[])[0].file_version).toBe(1)
      } finally { await legacyStage(item, next.key, true) }
      expect(await fx.row(item)).toMatchObject({ inline_text: '# legacy', epoch: 1 })
      expect((await fx.admin.query('SELECT version FROM chat.workspace_items WHERE id=$1', [item])).rows[0].version).toBe(1)
    } finally { page.close(); host.socket.destroy() }
  })

  it('a stale updated_at is refused with the stamp the file is at now; nothing is written', async () => {
    const item = await initial(), { updatedAt } = await read(item)
    await fx.admin.query("UPDATE chat.workspace_items SET inline_text='# changed meanwhile' WHERE id=$1", [item])
    const now = await stamp(item), next = await upload('# stale')
    const result = await replace(item, next.key, updatedAt)
    expect(result.ready).toMatchObject({ status: 409, body: { error: 'version-conflict', current_updated_at: now } })
    expect(await fx.row(item)).toMatchObject({ inline_text: '# changed meanwhile', epoch: 0 })
  })

  it('updated_at moves forward with every content change, even twice in one transaction', async () => {
    const item = await initial()
    await fx.admin.query('BEGIN')
    try {
      await fx.admin.query("UPDATE chat.workspace_items SET inline_text='one' WHERE id=$1", [item])
      const first = (await fx.admin.query("SELECT to_json(updated_at)#>>'{}' AS at FROM chat.workspace_items WHERE id=$1", [item])).rows[0].at
      await fx.admin.query("UPDATE chat.workspace_items SET inline_text='two' WHERE id=$1", [item])
      const second = (await fx.admin.query("SELECT to_json(updated_at)#>>'{}' AS at FROM chat.workspace_items WHERE id=$1", [item])).rows[0].at
      expect((await fx.admin.query('SELECT $1::timestamptz < $2::timestamptz AS later', [first, second])).rows[0].later).toBe(true)
      // A rename is not a content change.
      await fx.admin.query("UPDATE chat.workspace_items SET filename='renamed.md' WHERE id=$1", [item])
      expect((await fx.admin.query("SELECT to_json(updated_at)#>>'{}' AS at FROM chat.workspace_items WHERE id=$1", [item])).rows[0].at).toBe(second)
    } finally { await fx.admin.query('ROLLBACK') }
  })
})

describe('a read-only document is read, never written (one file = one object)', () => {
  it('/edit answers 409 read-only and the text and its stamp stay', async () => {
    const item = await readOnly(), before = await stamp(item)
    expect(await editFile(svc.url, token, item, '# fixed', '# edited')).toEqual({ status: 409, body: { error: 'read-only' } })
    expect((await fx.row(item))!.inline_text).toBe('# fixed')
    expect(await stamp(item)).toBe(before)
  })

  it('/replace answers 409 read-only, by stamp or by version; the database says file_read_only to the file service', async () => {
    const item = await readOnly(), { updatedAt } = await read(item), next = await upload('# replaced')
    expect(await stage(item, next.key, updatedAt)).toEqual({ status: 409, body: { error: 'read-only' } })
    expect(await legacyStage(item, next.key)).toEqual({ status: 409, body: { error: 'read-only' } })
    await expect(fx.admin.query('SELECT chat.files_replace_stage($1,$2,$3,$4,NULL,NULL,false,$5::timestamptz)', [item, user, user, next.key, updatedAt]))
      .rejects.toMatchObject({ hint: 'file_read_only', detail: item })
    // The message door refuses it the same way, before anything is placed.
    const sent = await caller.rpc('attachment_commit', { p_item_id: item, p_expected_updated_at: updatedAt, p_staging_key: next.key,
      p_chat_id: group, p_sender_user_id: user, p_file_name: 'fixed.md', p_message_id: randomUUID() })
    expect(sent.error).toMatchObject({ hint: 'file_read_only' })
    expect(await fx.row(item)).toMatchObject({ inline_text: '# fixed', epoch: 0 })
    expect(await stamp(item)).toBe(updatedAt)
  })

  it('a WebSocket connection to it is read-only: its edits never reach the file, while a writable file on the same connection takes them', async () => {
    const item = await readOnly(), before = await stamp(item), control = await initial('# control')
    const host = machine(svc.url, token), page = openPage(host, item, 0), writable = openPage(host, control, 0)
    await page.synced; await writable.synced
    try {
      expect(page.text()).toBe('# fixed')
      page.doc.getText('content').insert(0, 'ignored ')
      // Sent after the read-only page's update on the same socket: once it has arrived, so has that one.
      writable.doc.getText('content').insert(0, 'taken ')
      const served = (name: string) => svc.service.hocuspocus.documents.get(name)?.getText('content').toString()
      expect(await waitFor(() => served(`${control}@0`) === 'taken # control')).toBeGreaterThanOrEqual(0)
      expect(served(`${item}@0`)).toBe('# fixed')
      expect((await read(item)).text).toBe('# fixed')
      expect((await read(control)).text).toBe('taken # control')
      expect((await fx.row(item))!.inline_text).toBe('# fixed')
      expect(await stamp(item)).toBe(before)
    } finally { page.close(); writable.close(); host.socket.destroy() }
  })
})
