import pg from 'pg'
import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from 'vitest'
import { rewindLaterReleases } from '../../support/opsRollback'

/**
 * 20261220200000_attachment_message_keeps_bound_annotations: what it changes is tested with the sends it serves
 * (attachmentShare.test.ts: bind, then share or forward). Here only its rollback, which rewinds releases and so runs alone.
 */
const url = () => {
  const parsed = new URL(process.env.GUGU_INTEGRATION_DATABASE_URL ?? '')
  if (!['localhost', '127.0.0.1', '[::1]'].includes(parsed.hostname)) throw Error('attachmentMessageBoundAnnotations requires disposable loopback PostgreSQL')
  return parsed.href
}
let db: pg.Client
beforeAll(async () => { db = new pg.Client({ connectionString: url() }); await db.connect() })
afterAll(async () => { await db?.end() })
beforeEach(async () => { await db.query('BEGIN') })
afterEach(async () => { await db.query('ROLLBACK') })

const body = async () => (await db.query<{ md5: string }>(`SELECT md5(pg_get_functiondef('chat.attachment_message(text,text,text,text[],text,text,text,boolean,boolean,text,uuid,integer,text,uuid,boolean,jsonb,jsonb)'::regprocedure))`)).rows[0]!.md5
const installed = async () => (await db.query("SELECT 1 FROM gugu_install.releases WHERE version='20261220200000_attachment_message_keeps_bound_annotations'")).rows.length

it('the 20261220200000 rollback brings back the 20261220090000 body and removes the release', async () => {
  expect(await installed()).toBe(1)
  expect(await body()).not.toBe('0c546163ba62c730d36ba8ccc2f7d7f7')
  await rewindLaterReleases(db, { through: 'rollback-attachment-message-keeps-bound-annotations.sql' })
  expect(await body()).toBe('0c546163ba62c730d36ba8ccc2f7d7f7')
  expect(await installed()).toBe(0)
})
