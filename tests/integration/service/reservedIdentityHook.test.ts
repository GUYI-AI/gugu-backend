import { randomUUID } from 'node:crypto'
import pg from 'pg'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'

let db: pg.Client
const query = async (text: string, values: unknown[] = []) => (await db.query(text, values)).rows
const people: Record<string, string> = {}

async function answers() {
  const callers: Array<[string, string | null]> = [['none', null], ...Object.entries(people).filter(([name]) => !name.startsWith('agent')).map(([name, id]) => [name, id] as [string, string])]
  const targets: Array<[string, string | null]> = [...Object.entries(people), ['null', null], ['empty', ''], ['unknown', 'no-such-user']]
  const out: Record<string, unknown> = {}
  for (const [callerName, caller] of callers) {
    await query('SET LOCAL ROLE authenticated')
    await query("SELECT set_config('request.jwt.claim.sub',$1,true),set_config('request.jwt.claims',$2,true)",
      [caller ?? '', caller ? JSON.stringify({ sub: caller, role: 'authenticated' }) : ''])
    for (const [targetName, target] of targets) {
      out[`${callerName} as ${targetName}`] = (await query('SELECT chat.is_acting_as($1) AS v', [target]))[0].v
    }
    if (caller) out[`${callerName} as self`] = (await query('SELECT chat.is_acting_as($1) AS v', [caller]))[0].v
    await query('RESET ROLE')
  }
  return out
}

beforeAll(async () => {
  const url = new URL(process.env.GUGU_INTEGRATION_DATABASE_URL ?? '')
  if (!['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)) throw new Error('Disposable loopback database required')
  db = new pg.Client({ connectionString: url.href }); await db.connect()
})
afterAll(async () => { await db?.end() })
beforeEach(async () => {
  await query('BEGIN')
  for (const name of ['owner', 'other', 'removed', 'extension', 'agentOfOwner', 'agentOfOther', 'agentOfRemoved']) people[name] = randomUUID()
  const humans = ['owner', 'other', 'removed', 'extension'].map((name) => people[name])
  await query("INSERT INTO auth.users(id,email,raw_app_meta_data) SELECT id::uuid,id||'@acting-as.invalid',CASE WHEN id=$2 THEN '{\"gugu_account_kind\":\"extension_kind\"}'::jsonb ELSE '{}'::jsonb END FROM unnest($1::text[]) id", [humans, people.extension])
  await query("INSERT INTO identity.users(id,type,display_name) SELECT id,'human','Acting as' FROM unnest($1::text[]) id ON CONFLICT(id) DO UPDATE SET display_name=EXCLUDED.display_name", [humans])
  for (const [agent, owner] of [['agentOfOwner', 'owner'], ['agentOfOther', 'other'], ['agentOfRemoved', 'removed']]) {
    await query("INSERT INTO identity.gugu_devices(device_id,user_id,label,hostname,platform) VALUES($1,$2,'Acting as','fixture','linux')", ['device-' + people[agent], people[owner]])
    await query("INSERT INTO identity.users(id,type,display_name,owner_user_id,device_id) VALUES($1,'agent','Acting as agent',$2,$3)", [people[agent], people[owner], 'device-' + people[agent]])
  }
  await query('UPDATE identity.users SET removed_at = now() WHERE id = $1', [people.removed])
})
afterEach(async () => { await query('ROLLBACK') })

describe('hooks.reserved_identity', () => {
  it('ignores an account kind an extension wrote, under the installed community defaults', async () => {
    expect(await answers()).toMatchObject({ 'none as extension': true, 'extension as self': true, 'extension as extension': true })
  })

  it('refuses a reserved identity to every signed-in caller, its owner included', async () => {
    const plain = await answers()
    await query(`CREATE OR REPLACE FUNCTION hooks.reserved_identity(p_user_id text) RETURNS boolean
      LANGUAGE sql STABLE SET search_path = pg_catalog AS $$ SELECT p_user_id = ANY (ARRAY['${people.agentOfOwner}', '${people.other}']) $$`)
    const reserved = await answers()

    expect(reserved['owner as agentOfOwner']).toBe(false)
    expect(reserved['other as self']).toBe(false)
    // Server-side callers and every other pair answer as before.
    expect(reserved['none as agentOfOwner']).toBe(true)
    expect(reserved['none as other']).toBe(true)
    const changed = Object.keys(plain).filter((key) => plain[key] !== reserved[key]).sort()
    // 'other as other' and 'other as self' are the same call: the reserved human acting as itself.
    expect(changed).toEqual(['other as other', 'other as self', 'owner as agentOfOwner'])
  })

  it('keeps chat.is_acting_as grants and leaves the hook closed to API roles', async () => {
    const [row] = await query("SELECT proacl::text AS acl FROM pg_proc WHERE oid = 'chat.is_acting_as(text)'::regprocedure")
    expect(row.acl).toContain('authenticated=X/')
    expect(row.acl).toContain('service_role=X/')
    for (const role of ['anon', 'authenticated', 'service_role']) {
      const [grant] = await query("SELECT has_function_privilege($1, 'hooks.reserved_identity(text)', 'EXECUTE') AS execute", [role])
      expect(grant.execute).toBe(false)
    }
  })
})
