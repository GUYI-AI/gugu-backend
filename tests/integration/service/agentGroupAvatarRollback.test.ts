import { readFileSync } from 'node:fs'
import pg from 'pg'
import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from 'vitest'
import { rewindLaterReleases } from '../../support/opsRollback'

/** 20270101005930_agent_sets_managed_group_avatar: its behavior is in groupAdminAs. Here only its rollback, which rewinds releases. */
let db: pg.Client
beforeAll(async () => {
  const url = new URL(process.env.GUGU_INTEGRATION_DATABASE_URL ?? '')
  if (!['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) throw Error('agentGroupAvatarRollback requires disposable loopback PostgreSQL')
  db = new pg.Client({ connectionString: url.href }); await db.connect()
})
afterAll(async () => { await db?.end() })
beforeEach(async () => { await db.query('BEGIN') })
afterEach(async () => { await db.query('ROLLBACK') })

const state = async () => (await db.query(`SELECT pg_get_functiondef(f) AS def, has_function_privilege('authenticated',f,'execute') AS granted
  FROM (SELECT 'chat.update_group_as(text,jsonb,text)'::regprocedure AS f) t`)).rows[0]!

it('restores the manager-only rule, and the migration applies again on what it leaves', async () => {
  const applied = await state()
  expect(applied.granted).toBe(true)
  await rewindLaterReleases(db, { through: 'rollback-agent-sets-managed-group-avatar.sql' })
  const before = await state()
  expect(before.def).toContain('chat.require_group_manager(p_chat_id, p_as_user_id)')
  expect(before.granted).toBe(true)
  await db.query(readFileSync(new URL('../../../supabase/migrations/20270101005930_agent_sets_managed_group_avatar.sql', import.meta.url), 'utf8'))
  expect(await state()).toEqual(applied)
})
