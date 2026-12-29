import { createRequire } from 'node:module'
import { randomUUID } from 'node:crypto'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { createFixtureGroup } from '../../support/groupFixture'

interface DatabaseClient {
  connect(): Promise<void>
  end(): Promise<void>
  query<Row = Record<string, unknown>>(sql: string, values?: unknown[]): Promise<{ rows: Row[] }>
}
const { Client } = createRequire(import.meta.url)('pg') as {
  Client: new (config: { connectionString: string }) => DatabaseClient
}
let database: DatabaseClient
let owner: string
let item: string

async function asUser(id: string) {
  await database.query('SET LOCAL ROLE authenticated')
  await database.query("SELECT set_config('request.jwt.claims',$1,true)", [JSON.stringify({ sub: id, role: 'authenticated' })])
}

async function failure(sql: string, values: unknown[] = []) {
  await database.query('SAVEPOINT expected_failure')
  try {
    await database.query(sql, values)
  } catch (error) {
    await database.query('ROLLBACK TO SAVEPOINT expected_failure')
    return (error as Error).message
  } finally {
    await database.query('RELEASE SAVEPOINT expected_failure')
  }
  throw new Error('Expected the database operation to be refused')
}

beforeAll(async () => {
  const url = new URL(process.env.GUGU_INTEGRATION_DATABASE_URL ?? '')
  if (!['postgres:', 'postgresql:'].includes(url.protocol) || !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)) {
    throw new Error('workspaceMetadata.test requires a disposable loopback PostgreSQL database')
  }
  database = new Client({ connectionString: url.href })
  await database.connect()
})
afterAll(async () => { await database?.end() })
beforeEach(async () => {
  await database.query('BEGIN')
  owner = randomUUID()
  await database.query(`INSERT INTO auth.users(id,aud,role,email,raw_app_meta_data,raw_user_meta_data,created_at,updated_at)
    VALUES($1,'authenticated','authenticated',$2,'{"provider":"email","providers":["email"]}','{}',now(),now())`, [owner, `${owner}@workspace-metadata.invalid`])
  await database.query(`INSERT INTO identity.users(id,type,display_name) VALUES($1,'human','Metadata owner')
    ON CONFLICT(id) DO UPDATE SET display_name=EXCLUDED.display_name`, [owner])
  const group = randomUUID()
  await asUser(owner)
  await createFixtureGroup(database, [group, 'Metadata fixture', owner, '[]'])
  item = (await database.query<{ id: string }>('SELECT id FROM chat.workspace_create_document_as($1,$2,$3,$4)', [group, owner, 'notes.md', 'original content'])).rows[0]!.id
  await database.query('RESET ROLE')
})
afterEach(async () => { if (database) { await database.query('RESET ROLE'); await database.query('ROLLBACK') } })

describe('shared workspace metadata', () => {
  it('defaults to an empty object and rejects a non-object root', async () => {
    expect((await database.query('SELECT metadata FROM chat.workspace_items WHERE id=$1', [item])).rows).toEqual([{ metadata: {} }])
    expect(await failure("UPDATE chat.workspace_items SET metadata='[]'::jsonb WHERE id=$1", [item])).toMatch(/workspace_items_metadata_object/)
  })
})

describe('workspace feature functions', () => {
  it('keeps the four feature API functions closed to service_role', async () => {
    for (const signature of [
      'chat.workspace_get_as(text,text)',
      'chat.workspace_list_as(text,text,integer,integer,text,text,text,boolean)',
      'chat.workspace_search(text,text[],integer,text)',
      'chat.workspace_recent(integer,text)',
    ]) {
      const { rows } = await database.query<{ allowed: boolean }>(
        "SELECT has_function_privilege('service_role',$1,'EXECUTE') AS allowed", [signature])
      expect(rows[0]!.allowed, signature).toBe(false)
    }
  })
})
