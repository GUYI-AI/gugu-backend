// A read stores the open file's pending edits first (storedNow). An edit that reaches the open file while that store is on
// its way must still be stored: the read's store must not mark the document clean over it, or the last store before the
// file unloads skips it and the edit never reaches the database.
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { Fixture, SEED, adminUrl, filesConfig, getFile, machine, openPage, startFiles, startIssuer, waitFor, type Issuer, type Running } from './support.ts'

let fx: Fixture
let issuer: Issuer
let svc: Running
let chat: string
let person: string

beforeAll(async () => {
  fx = new Fixture()
  await fx.connect()
  issuer = await startIssuer()
  person = await fx.person('Read store race')
  chat = await fx.group(person, [])
  // Debounced stores are pushed out of the test: only the read and the unload store anything.
  svc = await startFiles(filesConfig(await fx.filesLogin(), issuer.jwksUrl, { debounceMs: 600_000, maxDebounceMs: 600_000 }))
})
afterAll(async () => {
  await svc?.close()
  await issuer?.close()
  await fx?.cleanup()
})

describe('a read that stores pending edits', () => {
  it('keeps an edit that reaches the open file while that store is on its way', async () => {
    const doc = await fx.file(chat, person, 'race.md', 'text/markdown', SEED)
    const name = `${doc}@0`
    const live = () => svc.service.hocuspocus.documents.get(name)?.getText('content').toString() ?? ''
    const host = machine(svc.url, await issuer.mint(person))
    const page = openPage(host, doc, 0)
    await page.synced
    page.doc.getText('content').insert(0, '‹BEFORE›')
    expect(await waitFor(() => live().includes('‹BEFORE›'), 10_000, 10)).toBeGreaterThanOrEqual(0)

    // Hold the row, so the read's store waits in its UPDATE.
    const holder = new pg.Client({ connectionString: adminUrl().href })
    await holder.connect()
    await holder.query('BEGIN')
    await holder.query('SELECT 1 FROM chat.workspace_items WHERE id = $1::uuid FOR UPDATE', [doc])
    const read = getFile(svc.url, await issuer.mint(person), doc)
    const waiting = async () => (await fx.admin.query(
      "SELECT count(*)::int AS n FROM pg_locks l JOIN pg_stat_activity a USING (pid) WHERE NOT l.granted AND a.query LIKE 'SELECT files_api.store(%'",
    )).rows[0].n > 0
    expect(await waitFor(waiting, 10_000, 10)).toBeGreaterThanOrEqual(0)

    // The edit lands while that store waits.
    page.doc.getText('content').insert(0, '‹DURING›')
    expect(await waitFor(() => live().includes('‹DURING›'), 10_000, 10)).toBeGreaterThanOrEqual(0)
    await holder.query('COMMIT')
    await holder.end()
    expect((await read).body.text).toContain('‹BEFORE›')

    // The last page closes: the file unloads, storing what it holds.
    page.close()
    host.socket.destroy()
    expect(await waitFor(() => !svc.service.hocuspocus.documents.has(name), 30_000, 10)).toBeGreaterThanOrEqual(0)
    expect((await fx.row(doc))!.inline_text).toContain('‹DURING›')
  })

  it('answers the failure of its own store, and only to the read that asked for it', async () => {
    const doc = await fx.file(chat, person, 'moved.md', 'text/markdown', SEED)
    const name = `${doc}@0`
    const live = () => svc.service.hocuspocus.documents.get(name)?.getText('content').toString() ?? ''
    const host = machine(svc.url, await issuer.mint(person))
    const page = openPage(host, doc, 0)
    await page.synced
    page.doc.getText('content').insert(0, '‹PENDING›')
    expect(await waitFor(() => live().includes('‹PENDING›'), 10_000, 10)).toBeGreaterThanOrEqual(0)

    // The epoch moves under the open file: its store cannot land, and the read that asked for it is told so.
    await fx.admin.query('UPDATE chat.workspace_items SET epoch = epoch + 1 WHERE id = $1::uuid', [doc])
    const first = await getFile(svc.url, await issuer.mint(person), doc)
    expect(first.status).toBe(409)
    expect(first.body.error).toBe('compacting')

    // The next read stores nothing new and answers the row as it is.
    const second = await getFile(svc.url, await issuer.mint(person), doc)
    expect(second.status).toBe(200)
    expect(second.body.epoch).toBe(1)
    expect(second.body.text).toBe((await fx.row(doc))!.inline_text)
    expect(second.body.text).not.toContain('‹PENDING›')

    page.close()
    host.socket.destroy()
  })
})
