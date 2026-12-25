import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { Fixture, adminUrl, editFile, filesConfig, machine, openPage, startFiles, startIssuer, waitFor, type Issuer, type Running } from './support.ts'

/**
 * An agent's edit of an open document is recorded as the agent's (last_agent_editor marks the file AI-generated), even
 * when it shares a write with what a person typed after it: a store already on its way holds the save lock, the agent
 * edits, the person types, and the next store carries both.
 */
let fx: Fixture
let issuer: Issuer
let svc: Running
let chat: string
const u = { a: '', b: '', agent: '' }

beforeAll(async () => {
  fx = new Fixture()
  await fx.connect()
  issuer = await startIssuer()
  const dbUrl = await fx.filesLogin()
  u.a = await fx.person('Typist')
  u.b = await fx.person('Agent owner')
  u.agent = await fx.agentOf(u.b, 'Editing agent')
  chat = await fx.group(u.b, [u.a, u.agent])
  svc = await startFiles(filesConfig(dbUrl, issuer.jwksUrl, { debounceMs: 100, maxDebounceMs: 300 }))
})
afterAll(async () => {
  await svc?.close()
  await issuer?.close()
  await fx?.cleanup()
})

describe('who a shared write names', () => {
  it('names the agent when a person typed after its edit', async () => {
    const { rows: [{ id }] } = await fx.admin.query<{ id: string }>(
      `INSERT INTO chat.workspace_items (chat_id, kind, filename, content_type, inline_text, size_bytes, created_by)
       VALUES ($1,'document','shared.md','text/markdown','seed',4,$2) RETURNING id`, [chat, u.b])
    const m = machine(svc.url, await issuer.mint(u.a))
    const page = openPage(m, id, 0)
    await page.synced
    const text = page.doc.getText('content')
    const served = () => svc.service.hocuspocus.documents.get(`${id}@0`)!.getText('content').toString()

    const locker = new pg.Client({ connectionString: adminUrl().href })
    await locker.connect()
    try {
      await locker.query('BEGIN')
      await locker.query('SELECT 1 FROM chat.workspace_items WHERE id = $1 FOR UPDATE', [id])
      text.insert(text.length, ' first')
      expect(await waitFor(async () => (await fx.admin.query(
        "SELECT 1 FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND query LIKE '%files_api.store%' AND pid <> pg_backend_pid()"
      )).rows.length > 0)).toBeGreaterThanOrEqual(0)

      const edit = editFile(svc.url, await issuer.mint(u.b), id, 'seed', 'AGENT', u.agent)
      expect(await waitFor(() => served().includes('AGENT'))).toBeGreaterThanOrEqual(0)
      text.insert(text.length, ' second')
      expect(await waitFor(() => served().includes('second'))).toBeGreaterThanOrEqual(0)
      await locker.query('ROLLBACK')
      expect((await edit).status).toBe(200)
    } finally {
      await locker.end()
    }
    const row = async () => (await fx.admin.query<{ inline_text: string; last_agent_editor: string | null }>(
      'SELECT inline_text, last_agent_editor FROM chat.workspace_items WHERE id = $1', [id])).rows[0]!
    expect(await waitFor(async () => (await row()).inline_text.includes('second'))).toBeGreaterThanOrEqual(0)
    expect((await row()).last_agent_editor).toBe(u.agent)
    page.close()
    m.socket.destroy()
  })
})
