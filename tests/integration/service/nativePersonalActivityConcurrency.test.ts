import { randomUUID } from 'node:crypto'
import pg from 'pg'
import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from 'vitest'

const url = process.env.GUGU_INTEGRATION_DATABASE_URL ?? ''
const at = '2026-01-01T00:00:00.000Z'
let a: pg.Client, b: pg.Client
let owner: string, device: string, agent: string, dm: string

beforeAll(async () => {
  if (!['127.0.0.1', 'localhost', '[::1]'].includes(new URL(url).hostname)) {
    throw Error('Native activity concurrency requires a disposable loopback database')
  }
  a = new pg.Client({ connectionString: url })
  b = new pg.Client({ connectionString: url })
  await a.connect(); await b.connect()
  for (const client of [a, b]) await client.query("SET statement_timeout='8s'")
})
afterAll(async () => { await a?.end(); await b?.end() })
beforeEach(async () => {
  ;[owner, device, agent, dm] = Array.from({ length: 4 }, randomUUID)
  await a.query('INSERT INTO auth.users(id,email) VALUES($1,$2)', [owner, owner + '@native-race.invalid'])
  await a.query("INSERT INTO identity.gugu_devices(device_id,user_id,label,hostname,platform) VALUES($1,$2,'Fixture','fixture','linux')", [device, owner])
  await a.query("INSERT INTO identity.users(id,type,display_name,owner_user_id,device_id) VALUES($1,'agent','Fixture',$2,$3)", [agent, owner, device])
  await a.query("INSERT INTO chat.chats(id,kind,name,creator_user_id) VALUES($1,'dm','Native race',$2)", [dm, owner])
  await a.query("INSERT INTO chat.chat_members(chat_id,user_id,role) VALUES($1,$2,'member'),($1,$3,'member')", [dm, owner, agent])
  // The real BEFORE INSERT trigger clears DM publication; publish the empty fixture explicitly.
  expect((await a.query('UPDATE chat.chat_members SET inbox_published_at=clock_timestamp() WHERE chat_id=$1', [dm])).rowCount).toBe(2)
})
afterEach(async () => {
  await a.query('ROLLBACK'); await b.query('ROLLBACK')
  await a.query('DELETE FROM chat.chats WHERE id=$1', [dm])
  await a.query('DELETE FROM auth.users WHERE id=$1', [owner])
})
const auth = (client: pg.Client) => client.query("SELECT set_config('request.jwt.claim.sub',$1,true)", [owner])
const publish = (client: pg.Client, id = randomUUID()) => client.query(
  'SELECT chat.publish_native_conversation_message($1,$2,$3,$4,$5,$6) AS value',
  [device, agent, 'race-session', id, dm, at],
)
const own = async (client: pg.Client) => (await client.query(
  'SELECT to_jsonb(m) AS value FROM chat.list_conversation_memberships($1) m WHERE m.user_id=$2', [[dm], owner],
)).rows[0].value
it('observes activity and its account boundary from one MVCC snapshot during a concurrent admission', async () => {
  await a.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY'); await auth(a)
  const before = await own(a)
  expect(before.native_personal_activity_revision).toBe('0')
  await b.query('BEGIN'); await auth(b)
  const published = (await publish(b)).rows[0].value
  await b.query('COMMIT')
  const during = (await a.query('SELECT chat.sync_snapshot() AS value')).rows[0].value
  expect(during.revision).toBe(before.personal_state_observed_revision)
  expect(during.memberships.find((seat: { user_id: string }) => seat.user_id === owner)).toMatchObject({
    native_personal_activity_at: null,
    native_personal_activity_revision: '0',
    personal_state_observed_revision: before.personal_state_observed_revision,
  })
  await a.query('COMMIT')
  await a.query('BEGIN'); await auth(a)
  const after = await own(a)
  expect(after.native_personal_activity_revision).toBe(published.account_revision)
  expect(after.personal_state_observed_revision).toBe(published.account_revision)
})
