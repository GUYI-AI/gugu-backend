import { randomUUID } from 'node:crypto'
import pg from 'pg'
import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from 'vitest'
import { rewindLaterReleases } from '../../support/opsRollback'

/**
 * 20270101003100_account_bots: what it does is tested in groupBots.test.ts. Here only its rollback, which rewinds
 * releases and so runs alone: a bot that was deleted while in no group does not hold it up.
 */
let db: pg.Client
beforeAll(async () => {
  const url = new URL(process.env.GUGU_INTEGRATION_DATABASE_URL ?? '')
  if (!['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) throw Error('accountBotsRollback requires disposable loopback PostgreSQL')
  db = new pg.Client({ connectionString: url.href }); await db.connect()
})
afterAll(async () => { await db?.end() })
beforeEach(async () => { await db.query('BEGIN') })
afterEach(async () => { await db.query('ROLLBACK') })

it('the rollback refuses a live bot in no group, and drops a deleted one’s token', async () => {
  const owner = randomUUID()
  await db.query('INSERT INTO auth.users(id,email) VALUES($1,$2)', [owner, owner + '@bots.test'])
  await db.query('SET LOCAL ROLE authenticated')
  await db.query("SELECT set_config('request.jwt.claims',$1,true)", [JSON.stringify({ sub: owner, role: 'authenticated' })])
  const bot = (await db.query("SELECT agent_user_id FROM identity.create_bot('Loose')")).rows[0].agent_user_id as string
  await db.query('RESET ROLE')

  await db.query('SAVEPOINT live')
  await expect(rewindLaterReleases(db, { through: 'rollback-account-bots.sql' })).rejects.toThrow('A bot has no group')
  await db.query('ROLLBACK TO SAVEPOINT live')

  await db.query('UPDATE identity.users SET removed_at = now() WHERE id=$1', [bot])
  await rewindLaterReleases(db, { through: 'rollback-account-bots.sql' })
  expect((await db.query('SELECT 1 FROM identity.bot_tokens WHERE agent_user_id=$1', [bot])).rows).toEqual([])
  expect((await db.query("SELECT to_regprocedure('identity.create_bot(text,text)') AS f")).rows).toEqual([{ f: null }])
})
