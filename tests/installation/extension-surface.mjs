import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const surface = JSON.parse(readFileSync(new URL('../../extension-surface.json', import.meta.url), 'utf8'))

export async function checkExtensionSurface(query, releases) {
  assert.deepEqual(await query(`
    SELECT 'hooks.' || proname || '(' || oidvectortypes(proargtypes) || ')' AS signature,
           pg_get_function_result(oid) AS returns
    FROM pg_proc WHERE pronamespace = 'hooks'::regnamespace ORDER BY signature`), surface)

  for (const role of ['anon', 'authenticated', 'service_role']) {
    assert.deepEqual(await query(`SELECT has_schema_privilege('${role}', 'hooks', 'USAGE') AS usage,
      bool_or(has_function_privilege('${role}', oid, 'EXECUTE')) AS execute
      FROM pg_proc WHERE pronamespace = 'hooks'::regnamespace`), [{ usage: false, execute: false }])
  }
  for (const view of ['message_call_stream', 'message_recipient_state']) {
    assert.deepEqual(await query(`SELECT 'security_invoker=true' = ANY(reloptions) AS invoker,
      has_table_privilege('anon', oid, 'SELECT') OR has_table_privilege('authenticated', oid, 'SELECT')
      OR has_table_privilege('service_role', oid, 'SELECT') AS readable
      FROM pg_class WHERE oid = 'chat_private.${view}'::regclass`), [{ invoker: true, readable: false }])
  }
  const release = releases.at(-1).version.slice(0, 14)
  await query('BEGIN')
  try {
    assert.deepEqual(await query(`SELECT hooks.principal_live(NULL) AS live, hooks.principal_session_valid() AS valid,
        hooks.personal_principal_eligible(NULL) AS eligible, allowed, session_required
        FROM hooks.file_session(NULL, 'not-a-uuid')`),
      [{ live: true, valid: true, eligible: true, allowed: true, session_required: false }])
    await query("SELECT hooks.agent_born('not-an-agent', 'not-a-chat')")
    await query("SELECT hooks.file_saved('one', '{}')")
    assert.deepEqual(await query("SELECT hooks.accounts_by_email('who@example.invalid') AS id"), [])
    assert.deepEqual(await query("SELECT hooks.friendship_exempt('one', 'another') AS exempt"), [{ exempt: false }])
    assert.deepEqual(await query("SELECT hooks.group_teammate('no-chat', 'one') AS teammate"), [{ teammate: null }])
    assert.deepEqual(await query("SELECT hooks.sandbox_rule_required('one') AS required"), [{ required: false }])
    assert.deepEqual(await query("SELECT hooks.agent_access('one', 'another') AS access"), [{ access: false }])
    // A malformed extension answer is an installation error, never an ordinary file denial.
    await query('SAVEPOINT contract')
    await query(`CREATE OR REPLACE FUNCTION hooks.file_session(p_actor uuid, p_session text)
      RETURNS TABLE(allowed boolean, session_required boolean) LANGUAGE sql STABLE SET search_path = pg_catalog
      AS $$ SELECT true, NULL::boolean $$`)
    await assert.rejects(query("SELECT * FROM chat.files_authorize(NULL, gen_random_uuid()::text, NULL, NULL)"),
      /hooks.file_session must return non-null flags/)
    await query('ROLLBACK TO contract')
    assert.deepEqual(await query('SELECT identity.personal_principal_is_eligible(NULL) AS eligible'), [{ eligible: false }])
    for (const role of ['anon', 'authenticated']) {
      await query(`SET LOCAL ROLE ${role}`)
      assert.deepEqual(await query('SELECT public.capabilities() AS result'), [{ result: { release, capabilities: [], max_client_version: null } }])
      await query('RESET ROLE')
    }
    await query('UPDATE identity.installation_machine_limits SET max_machines=11, max_tunnel_machines=2 WHERE id')
    await query('SET LOCAL ROLE service_role')
    assert.deepEqual(await query('SELECT * FROM identity.machine_limits_for(NULL)'),
      [{ max_machines: 11, max_tunnel_machines: 2, plan_id: 'installation' }])
    await query('RESET ROLE')

    const held = () => query(`SELECT identity.storage_object_is_referenced('chat-media','example/object') AS retained`)
    assert.deepEqual(await held(), [{ retained: false }])
    // An extension can supply each policy without changing the callers.
    await query(`CREATE OR REPLACE FUNCTION hooks.capabilities() RETURNS text[]
      LANGUAGE sql STABLE SET search_path = pg_catalog AS $$ SELECT ARRAY['sample'] $$;
      CREATE OR REPLACE FUNCTION hooks.machine_limits(p_user_id uuid)
      RETURNS TABLE(max_machines integer, max_tunnel_machines integer, plan_id text)
      LANGUAGE sql STABLE SET search_path = pg_catalog AS $$ SELECT 7, 1, p_user_id::text $$;
      CREATE OR REPLACE FUNCTION hooks.storage_object_is_referenced(p_bucket text, p_name text)
      RETURNS boolean LANGUAGE sql STABLE SET search_path = pg_catalog
      AS $$ SELECT p_bucket = 'chat-media' AND p_name = 'example/object' $$`)
    assert.deepEqual(await held(), [{ retained: true }])
    await query("INSERT INTO chat.file_blobs(bucket_id,object_name,size_bytes,content_type) VALUES ('chat-media','example/object',1,'image/png')")
    assert.deepEqual(await query(`SELECT chat.file_blob_held_until(id) = 'infinity'::timestamptz AS held
      FROM chat.file_blobs WHERE bucket_id='chat-media' AND object_name='example/object'`), [{ held: true }])
    const id = '00000000-0000-4000-8000-000000000001'
    assert.deepEqual(await query(`SELECT * FROM identity.machine_limits_for('${id}')`),
      [{ max_machines: 7, max_tunnel_machines: 1, plan_id: id }])
    assert.deepEqual(await query('SELECT public.capabilities() AS result'), [{ result: { release, capabilities: ['sample'], max_client_version: null } }])
  } finally {
    await query('ROLLBACK')
  }
}
