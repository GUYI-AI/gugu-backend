import { randomUUID } from 'node:crypto'
import pg from 'pg'
import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from 'vitest'

const db = new pg.Client({ connectionString: process.env.GUGU_INTEGRATION_DATABASE_URL })

const start = (address: string | null) => db.query('SELECT public.server_login_start($1,$2,$3,$4)',
  [randomUUID(), randomUUID(), '{}', address])
const limited = async (address: string | null) => {
  await db.query('SAVEPOINT attempt')
  try {
    await start(address)
    return false
  } catch (error) {
    if ((error as { code?: string }).code !== 'PT429') throw error
    return true
  } finally { await db.query('ROLLBACK TO SAVEPOINT attempt') }
}

beforeAll(() => db.connect())
afterAll(() => db.end())
beforeEach(async () => {
  await db.query('BEGIN')
  await db.query('DELETE FROM identity.server_login_requests')
  await db.query('SET LOCAL ROLE service_role')
})
afterEach(() => db.query('ROLLBACK'))

it('allows one address thirty requests in ten minutes', async () => {
  for (let i = 0; i < 30; i += 1) await start('198.51.100.7')
  expect(await limited('198.51.100.7')).toBe(true)
  expect(await limited('198.51.100.8')).toBe(false)
  await db.query("UPDATE identity.server_login_requests SET created_at = now() - interval '11 minutes'")
  expect(await limited('198.51.100.7')).toBe(false)
})

it('counts an IPv6 /64 as one source, and an IPv4-mapped address on its own', async () => {
  for (let i = 0; i < 30; i += 1) await start(`2001:db8:1:1::${i + 1}`)
  expect(await limited('2001:db8:1:1:ffff::1')).toBe(true)
  expect(await limited('2001:db8:1:2::1')).toBe(false)
  for (let i = 0; i < 30; i += 1) await start('::ffff:198.51.100.7')
  expect(await limited('::ffff:198.51.100.7')).toBe(true)
  expect(await limited('::ffff:198.51.100.8')).toBe(false)
})

it('gives requests with no readable address one shared allowance', async () => {
  for (let i = 0; i < 30; i += 1) await start(i % 2 ? 'not-an-address' : null)
  expect(await limited(null)).toBe(true)
  expect(await limited('198.51.100.7')).toBe(false)
})
