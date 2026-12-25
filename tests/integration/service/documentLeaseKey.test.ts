import { Client } from 'pg'
import { afterAll, beforeAll, expect, it } from 'vitest'

let db: Client
beforeAll(async () => {
  const url = new URL(process.env.GUGU_INTEGRATION_DATABASE_URL ?? process.env.GUGU_DATABASE_URL ?? '')
  if (!['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) throw Error('Disposable loopback database required')
  db = new Client({ connectionString: url.href }); await db.connect()
})
afterAll(async () => { await db?.end() })

it('an installation has its own 32-byte document lease key, read by service_role only', async () => {
  const read = async (role: string) => {
    await db.query('BEGIN')
    try {
      await db.query(`SET LOCAL ROLE ${role}`)
      return (await db.query('SELECT chat.legacy_document_lease_key() AS v')).rows[0]!.v as string
    } finally { await db.query('ROLLBACK') }
  }
  expect(await read('service_role')).toMatch(/^[0-9a-f]{64}$/)
  for (const role of ['anon', 'authenticated']) await expect(read(role)).rejects.toMatchObject({ code: '42501' })
})
