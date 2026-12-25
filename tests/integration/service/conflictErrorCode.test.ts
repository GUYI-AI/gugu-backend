import { Client } from 'pg'
import { expect, it } from 'vitest'

// 40001 tells PostgREST that the database rolled the transaction back and it should run again, which it does without
// limit. A function's own refusal (a stale version, a lost lease) therefore answers PT409 (HTTP 409).
it('no installed function raises 40001 itself', async () => {
  const db = new Client({ connectionString: process.env.GUGU_INTEGRATION_DATABASE_URL })
  await db.connect()
  try {
    const { rows } = await db.query(`SELECT n.nspname || '.' || p.proname AS name FROM pg_proc p
      JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname NOT IN ('pg_catalog', 'information_schema')
        AND p.prosrc ~* '(ERRCODE|SQLSTATE)\\s*(=\\s*)?''(40001|serialization_failure)''' ORDER BY 1`)
    expect(rows.map((row) => row.name)).toEqual([])
  } finally {
    await db.end()
  }
})
