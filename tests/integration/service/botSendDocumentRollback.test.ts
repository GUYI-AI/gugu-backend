import pg from 'pg'
import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from 'vitest'
import { rewindLaterReleases } from '../../support/opsRollback'

/**
 * 20261220210000_bot_api_send_document: what it changes is tested with the sends it serves (botSendDocument.test.ts).
 * Here only its rollback, which rewinds releases and so runs alone: the five functions it changed (the write's recipients
 * trigger chat.apply_default_recipients among them) come back as the base
 * had them (pg_get_functiondef md5 of a database with 20261220200000 installed, dev ae5bb8af), the functions it added
 * are gone, and so is its release.
 */
const url = () => {
  const parsed = new URL(process.env.GUGU_INTEGRATION_DATABASE_URL ?? '')
  if (!['localhost', '127.0.0.1', '[::1]'].includes(parsed.hostname)) throw Error('botSendDocumentRollback requires disposable loopback PostgreSQL')
  return parsed.href
}
let db: pg.Client
beforeAll(async () => { db = new pg.Client({ connectionString: url() }); await db.connect() })
afterAll(async () => { await db?.end() })
beforeEach(async () => { await db.query('BEGIN') })
afterEach(async () => { await db.query('ROLLBACK') })

const BASE: Record<string, string> = {
  'chat.attachments_call_for(uuid,text,jsonb)': 'd6278881be70200bad0d47c4c899d738',
  'chat_private.bot_api_send_message(text,jsonb)': '75990178a6668dc00e838b59569a23eb',
  'chat_private.bot_api_message(jsonb,text)': 'cbfa1ee7e1ec627738a450caa08e5829',
  'chat.bot_api_call(text,text,jsonb)': '354551d8f71f6a9c9ba139479ac613d6',
  'chat.apply_default_recipients()': 'd6c1d41b5635ddf17617246cadad170f',
}
const ADDED = ['chat_private.bot_api_document_max_bytes', 'chat_private.bot_api_upload', 'chat_private.bot_api_addressing',
  'chat_private.bot_api_sent', 'chat_private.bot_api_send_document', 'chat_private.bot_api_document_check',
  'chat_private.bot_api_checked', 'chat_private.bot_api_upload_release', 'chat_private.addressed_recipients']

const bodies = async () => Object.fromEntries((await db.query<{ sig: string; md5: string }>(
  'SELECT s AS sig, md5(pg_get_functiondef(s::regprocedure)) AS md5 FROM unnest($1::text[]) s', [Object.keys(BASE)])).rows
  .map((row) => [row.sig, row.md5]))
const added = async () => (await db.query<{ name: string }>(`SELECT n.nspname || '.' || p.proname AS name FROM pg_proc p
  JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname || '.' || p.proname = ANY($1::text[]) ORDER BY 1`, [ADDED])).rows.map((row) => row.name)
const installed = async () => (await db.query("SELECT 1 FROM gugu_install.releases WHERE version='20261220210000_bot_api_send_document'")).rows.length

it('the 20261220210000 rollback brings back the base bodies of the five functions it changed and drops what it added', async () => {
  expect(await installed()).toBe(1)
  const before = await bodies()
  for (const [sig, md5] of Object.entries(BASE)) expect([sig, before[sig]]).not.toEqual([sig, md5])
  expect(await added()).toEqual([...ADDED].sort())
  await rewindLaterReleases(db, { through: 'rollback-bot-api-send-document.sql' })
  expect(await bodies()).toEqual(BASE)
  expect(await added()).toEqual([])
  expect(await installed()).toBe(0)
})
