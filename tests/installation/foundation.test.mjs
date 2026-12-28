import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import pg from 'pg'
import { authAuditIndexPresent, foundationDigest, installFoundation, installReleases, releases, verifyInstalled } from '../../scripts/foundation.mjs'
import { assertAllocatedProjectPublisher, assertNoChatFileHost } from './project-publisher-contract.mjs'
import { assertConnectionAuthorityReader } from './platform-connection-authority-fixture.mjs'
import { assertConnectionManagementGate } from './platform-connection-upgrade-fixture.mjs'
import { connectionSettleUnknownVersion, installConnectionSettleUnknownWithEvidence } from './platform-connection-settle-fixture.mjs'
import { checkExtensionSurface } from './extension-surface.mjs'

// A provider directory row as clients since 0.3.2 publish it.
const releasedDirectoryRow = Object.freeze({ providerId: 'amap', configured: false, displayName: 'AMap',
  catalog: { categoryId: 'life', aliases: ['AMap', '高德地图', '高德'] } })

// Deliberately requires an empty, disposable Supabase PostgreSQL 17 instance.
// Never resets schemas, migration history, or user data to make a test pass.
test('fresh foundation, repeat installation, authorization and refusal guards', async (t) => {
  const url = new URL(process.env.GUGU_INSTALL_TEST_DATABASE_URL ?? '')
  assert.ok(['postgres:', 'postgresql:'].includes(url.protocol))
  assert.ok(['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname), 'installation tests require loopback PostgreSQL')
  const db = new pg.Client({ connectionString: url.href })
  await db.connect()
  const query = async (sql) => {
    const result = await db.query(sql)
    return Array.isArray(result) ? result.at(-1).rows : result.rows
  }
  try {
    assert.equal((await query("SELECT to_regnamespace('identity') AS existing"))[0].existing, null, 'use a fresh dedicated fixture')
    // What setup gives a new self-hosted server. GUGU_TEST_SEARCH_PARTITIONS=8 runs the same checks on the larger layout.
    const searchPartitions = Number(process.env.GUGU_TEST_SEARCH_PARTITIONS ?? 1)
    assert.deepEqual(await installFoundation(query, { searchPartitions }), { installed: true, digest: foundationDigest })
    assert.equal(await authAuditIndexPresent(query), false, 'fresh installation must not prebuild the Auth owner index')
    const versions = releases.map((release) => release.version)
    const settleRelease = releases.find(release => release.version === connectionSettleUnknownVersion)
    assert.ok(settleRelease)
    const releaseQuery = (sql) => sql.includes(settleRelease.sql)
      ? installConnectionSettleUnknownWithEvidence({ db, query, sql, test: (name, action) => t.test(name, action) }) : query(sql)
    assert.deepEqual(await installReleases(releaseQuery), { applied: versions, versions })
    await t.test('each search partition has every index of the table, and its grants', async () => {
      assert.deepEqual(await query(`SELECT count(*)::integer AS partitions,
          min((SELECT count(*) FROM pg_index i JOIN pg_inherits x ON x.inhrelid=i.indexrelid WHERE i.indrelid=h.inhrelid AND i.indisvalid))::integer
            - (SELECT count(*) FROM pg_index WHERE indrelid=h.inhparent)::integer AS missing,
          bool_and(has_table_privilege('service_role',h.inhrelid,'SELECT,INSERT,UPDATE,DELETE')) AS service,
          bool_or(has_table_privilege('authenticated',h.inhrelid,'SELECT')) AS member
        FROM pg_inherits h WHERE h.inhparent='chat.message_search_docs'::regclass GROUP BY h.inhparent`),
      [{ partitions: searchPartitions, missing: 0, service: true, member: false }])
    })
    for (const check of [assertConnectionAuthorityReader, assertConnectionManagementGate]) {
      await query('BEGIN')
      try { await check(db, (name, action) => t.test(name, action)) } finally { await query('ROLLBACK') }
    }
    await t.test('the Auth log cleanup runs without the platform index', async () => {
      assert.equal(await authAuditIndexPresent(query), false)
      await db.query('BEGIN')
      try {
        await db.query("SET LOCAL statement_timeout='2s'")
        await db.query("INSERT INTO auth.audit_log_entries(id,payload,created_at) VALUES(gen_random_uuid(),'{}',now()-interval '181 days')")
        assert.equal((await query('SELECT identity.prune_auth_audit_log(1) AS n'))[0].n, 1)
      } finally { await db.query('ROLLBACK') }
    })
    await t.test('Auth audit sort flags must match the cleanup order on both keys', async () => {
      // Use real PostgreSQL metadata without changing the platform-owned table or requiring its owner.
      const check = () => authAuditIndexPresent((sql) => query(sql.replaceAll('auth.audit_log_entries', 'pg_temp.audit_log_entries')))
      await db.query('BEGIN')
      try {
        await db.query('CREATE TEMP TABLE audit_log_entries(created_at timestamptz, id uuid)')
        for (const keys of ['created_at ASC, id DESC', 'created_at DESC, id ASC', 'created_at NULLS FIRST, id', 'id, created_at']) {
          await db.query(`CREATE INDEX audit_log_entries_created_at_id_idx ON pg_temp.audit_log_entries(${keys})`)
          await assert.rejects(check(), /invalid or differs/, keys)
          await db.query('DROP INDEX pg_temp.audit_log_entries_created_at_id_idx')
        }
        await db.query('CREATE INDEX audit_log_entries_created_at_id_idx ON pg_temp.audit_log_entries(created_at,id)')
        assert.equal(await check(), true)
      } finally { await db.query('ROLLBACK') }
    })
    await t.test('account erasure can find both kinds of message references in one GIN index', async () => {
      assert.deepEqual(await query(`SELECT pg_get_indexdef(i.indexrelid, 1, true) AS recipients, pg_get_indexdef(i.indexrelid, 2, true) AS hidden,
          first_key.opcname AS recipients_ops, second_key.opcname AS hidden_ops
        FROM pg_index i JOIN pg_class c ON c.oid=i.indexrelid JOIN pg_am am ON am.oid=c.relam
        JOIN pg_opclass first_key ON first_key.oid=i.indclass[0]
        JOIN pg_opclass second_key ON second_key.oid=i.indclass[1]
        WHERE i.indexrelid=to_regclass('chat.messages_erasure_refs_idx') AND i.indrelid='chat.messages'::regclass
          AND am.amname='gin' AND i.indisvalid AND i.indisready AND i.indpred IS NULL AND i.indnkeyatts=2`),
      [{ recipients: 'to_user_ids', hidden: 'deleted_for_user_ids', recipients_ops: 'array_ops', hidden_ops: 'jsonb_ops' }])
    })
    await t.test('every cascade from a message finds its rows by index', async () => {
      // Without one, each deleted message reads the whole referencing table, and erasing an account outlasts its request.
      assert.deepEqual(await query(`SELECT c.conrelid::regclass::text AS unindexed FROM pg_constraint c
        WHERE c.contype='f' AND c.conparentid=0 AND c.confrelid='chat.messages'::regclass AND c.confdeltype IN ('c','n','d')
          AND NOT EXISTS (SELECT 1 FROM pg_index i WHERE i.indrelid=c.conrelid AND i.indisvalid
            AND i.indkey[0]=c.conkey[1]
            AND (i.indpred IS NULL OR pg_get_expr(i.indpred,i.indrelid) ~ '^[(][a-z_]+ IS NOT NULL[)]$'))`), [])
    })
    await t.test('private extension surface, public capabilities and installation limits', () => checkExtensionSurface(query, releases))
    await t.test('the installed backend accepts what 0.3.2 clients publish for a provider directory row', async () => {
      await query(`SELECT identity.assistant_panel_validate('integrations','catalog:amap','${JSON.stringify(releasedDirectoryRow)}'::jsonb)`)
    })
    await t.test('a provider directory row may carry its body file label; nothing else may', async () => {
      // Desktop clients since GUYI-AI/gugu#3895 send this label; a refusal made them rename the body file on every retry.
      const validate = (domain, key, data) => db.query('SELECT identity.assistant_panel_validate($1,$2,$3)', [domain, key, data])
      const refused = 'Panel catalog body label must be a file label on a provider directory row'
      await validate('integrations', 'catalog:amap', { ...releasedDirectoryRow, catalogBodyLabel: 'catalog:amap (configurable, not connected)' })
      for (const [label, domain, key, data, message] of [
        ['account row', 'integrations', '["amap","default"]', { providerId: 'amap', accountId: 'default', configured: true, catalogBodyLabel: 'x' }, refused],
        ['another domain', 'memory', 'note.md', { title: 'x', catalogBodyLabel: 'x' }, 'Panel data has unsupported fields'],
        ['collection marker', 'integrations', '__collection__:d', { state: 'ready', schemaVersion: 1, itemCount: 0, catalogBodyLabel: 'x' }, 'Panel data has unsupported fields'],
        ['not text', 'integrations', 'catalog:x', { providerId: 'x', configured: false, catalogBodyLabel: 3 }, refused],
        ['empty', 'integrations', 'catalog:x', { providerId: 'x', configured: false, catalogBodyLabel: '' }, refused],
        ['201 characters', 'integrations', 'catalog:x', { providerId: 'x', configured: false, catalogBodyLabel: 'a'.repeat(201) }, refused],
        ['path separator', 'integrations', 'catalog:x', { providerId: 'x', configured: false, catalogBodyLabel: 'a/b' }, refused],
        ['backslash', 'integrations', 'catalog:x', { providerId: 'x', configured: false, catalogBodyLabel: 'a\\b' }, refused],
        ['control character', 'integrations', 'catalog:x', { providerId: 'x', configured: false, catalogBodyLabel: 'a\nb' }, refused],
      ]) await assert.rejects(validate(domain, key, data), error => error.code === '22023' && error.message === message, label)
    })
    await t.test('installed publishers retain directory-allocated names and private grants', async () => {
      await assertAllocatedProjectPublisher(query)
    })
    await t.test('no installed function knows a chat file host', async () => {
      await assertNoChatFileHost(query)
    })
    assert.equal((await query('SHOW row_security'))[0].row_security, 'on', 'dump settings stay local to the installation transaction')
    const before = await query('SELECT version,digest,installed_at FROM gugu_install.releases')
    // Running setup again never changes the number of search partitions, whichever it would give a new database.
    for (const other of [1, 8]) assert.deepEqual(await installFoundation(query, { searchPartitions: other }), { installed: false, digest: foundationDigest })
    assert.deepEqual(await installReleases(query), { applied: [], versions })
    assert.deepEqual(await query("SELECT count(*)::integer AS n FROM pg_inherits WHERE inhparent='chat.message_search_docs'::regclass"), [{ n: searchPartitions }])
    await assertAllocatedProjectPublisher(query)
    assert.deepEqual(await query('SELECT version,digest,installed_at FROM gugu_install.releases'), before)
    assert.equal((await query("SELECT count(*)::integer AS n FROM pg_policies WHERE schemaname='realtime' AND policyname LIKE 'gugu_%'"))[0].n, 8)
    assert.equal((await query("SELECT count(*)::integer AS n FROM cron.job WHERE active AND jobname IN ('device-lease-sweep','file-blob-upload-sweep','file-blob-gc-kick')"))[0].n, 3)
    assert.equal((await query("SELECT to_regnamespace('billing') AS billing"))[0].billing, null)
    assert.equal((await query("SELECT count(*)::integer AS n FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='public' AND p.proname IN ('model_access_reserve','cloud_computer_charge','gateway_pool_claim')"))[0].n, 0)

    await t.test('session archival state is readable, writes are RPC-only and replaced APIs retain their grants', async () => {
      for (const table of ['identity.agent_session_archive_intervals', 'chat.message_agent_delivery_blocks']) {
        assert.equal((await db.query('SELECT relrowsecurity AS enabled FROM pg_class WHERE oid=$1::regclass', [table])).rows[0].enabled, true)
        for (const role of ['anon', 'authenticated']) {
          for (const privilege of ['INSERT', 'UPDATE', 'DELETE']) {
            assert.equal((await db.query('SELECT has_table_privilege($1,$2,$3) AS allowed', [role, table, privilege])).rows[0].allowed, false)
          }
        }
      }
      for (const column of ['session_archived_at', 'session_lifecycle_revision', 'session_lifecycle_operation_id']) {
        assert.equal((await db.query("SELECT has_column_privilege('authenticated','identity.users',$1,'SELECT') AS allowed", [column])).rows[0].allowed, true)
        assert.equal((await db.query("SELECT has_column_privilege('authenticated','identity.users',$1,'UPDATE') AS allowed", [column])).rows[0].allowed, false)
      }
      for (const signature of [
        'identity.set_agent_session_archival(text,text,uuid,bigint,timestamp with time zone,jsonb)',
        'identity.pull_agent_inbox_v2(text,text,bigint,integer,jsonb,bigint,boolean)',
        'identity.recheck_device_command_execution(uuid,uuid)', 'chat.sync_snapshot()',
      ]) {
        assert.equal((await db.query("SELECT has_function_privilege('authenticated',$1,'EXECUTE') AS allowed", [signature])).rows[0].allowed, true)
        assert.equal((await db.query("SELECT has_function_privilege('anon',$1,'EXECUTE') AS allowed", [signature])).rows[0].allowed, false)
      }
      assert.equal((await query("SELECT has_function_privilege('authenticated','identity.assert_device_command_post_context(uuid,uuid,text,text,text,text[])','EXECUTE') AS allowed"))[0].allowed, false)
    })

    await db.query('BEGIN')
    try {
      const [owner, member, outsider, chat, message] = Array.from({ length: 5 }, randomUUID)
      for (const id of [owner, member, outsider]) {
        await db.query(`INSERT INTO auth.users (id,aud,role,email,raw_app_meta_data,raw_user_meta_data,created_at,updated_at)
          VALUES ($1,'authenticated','authenticated',$2,'{"provider":"email"}','{}',now(),now())`, [id, id + '@foundation.example.test'])
      }
      assert.equal((await db.query('SELECT count(*)::integer AS n FROM identity.users WHERE id=ANY($1)', [[owner, member, outsider]])).rows[0].n, 3, 'Auth trigger creates identities without commercial schemas')
      await db.query("INSERT INTO chat.chats(id,kind,name,creator_user_id) VALUES ($1,'group','installation fixture',$2)", [chat, owner])
      await db.query("INSERT INTO chat.chat_members(chat_id,user_id,role) VALUES ($1,$2,'owner'),($1,$3,'member')", [chat, owner, member])
      await db.query('INSERT INTO chat.messages(id,chat_id,sender_user_id,content) VALUES ($1,$2,$3,$4)', [message, chat, owner, 'private fixture'])
      await db.query("INSERT INTO identity.gugu_devices(device_id,user_id,label,hostname,platform) VALUES ($1,$2,'fixture','fixture','linux')", ['foundation-' + owner, owner])
      await db.query('SET LOCAL ROLE authenticated')
      for (const [actor, visible] of [[owner, 1], [member, 1], [outsider, 0]]) {
        await db.query("SELECT set_config('request.jwt.claim.sub',$1,true)", [actor])
        assert.equal((await db.query('SELECT count(*)::integer AS n FROM chat.messages WHERE id=$1', [message])).rows[0].n, visible)
        assert.equal((await db.query('SELECT count(*)::integer AS n FROM identity.gugu_devices WHERE user_id=$1', [owner])).rows[0].n, actor === owner ? 1 : 0)
      }
    } finally {
      await db.query('ROLLBACK')
    }
    await t.test('project metadata tables are closed and only intended read/publish APIs are granted', async () => {
      assert.equal((await query("SELECT to_regclass('chat.file_temporary_transfers') AS t"))[0].t, null)
      for (const table of ['file_upload_requests']) {
        assert.equal((await query(`SELECT relrowsecurity AS enabled FROM pg_class WHERE oid='chat.${table}'::regclass`))[0].enabled, true)
        for (const role of ['anon','authenticated']) {
          for (const privilege of ['SELECT','INSERT','UPDATE','DELETE']) {
            assert.equal((await db.query('SELECT has_table_privilege($1,$2,$3) AS allowed', [role,'chat.'+table,privilege])).rows[0].allowed, false)
          }
        }
      }
      for (const signature of ['file_project_policy_as(text,text,text,boolean,boolean,text)','file_project_policy_for(text,text)']) {
        assert.equal((await db.query('SELECT to_regprocedure($1) AS f', ['chat.'+signature])).rows[0].f, null)
      }
      for (const signature of ['file_device_publish(uuid,text,text,text,text,bigint,text,text,integer,uuid,jsonb,text,integer,integer,timestamp with time zone,text,text)',
        'file_resolve_as(jsonb,text)','file_upload_request(jsonb,text)','file_device_upload_settle(uuid,text)']) {
        assert.equal((await db.query("SELECT has_function_privilege('authenticated',$1,'EXECUTE') AS allowed", ['chat.'+signature])).rows[0].allowed, true)
        assert.equal((await db.query("SELECT has_function_privilege('anon',$1,'EXECUTE') AS allowed", ['chat.'+signature])).rows[0].allowed, false)
      }
      // A later release that replaces file resolution must keep it read-only (STABLE), or the planner calls it per row.
      assert.equal((await query("SELECT provolatile FROM pg_proc WHERE oid='chat.file_resolve_as(jsonb,text)'::regprocedure"))[0].provolatile, 's')
    })
    await t.test('workspace metadata is an object and its atomic helper has no API grants', async () => {
      const column = (await db.query("SELECT is_nullable,column_default,data_type FROM information_schema.columns WHERE table_schema='chat' AND table_name='workspace_items' AND column_name='metadata'")).rows[0]
      assert.equal(column.is_nullable, 'NO')
      assert.equal(column.data_type, 'jsonb')
      assert.equal(column.column_default, "'{}'::jsonb")
      for (const role of ['anon','authenticated','service_role','gugu_files']) {
        assert.equal((await db.query("SELECT has_function_privilege($1,'chat.workspace_set_metadata(uuid,text,jsonb)','EXECUTE') AS allowed", [role])).rows[0].allowed, false)
      }
    })
    await db.query('BEGIN')
    try {
      await db.query('CREATE FUNCTION public.foundation_acl_probe() RETURNS integer LANGUAGE sql AS $$SELECT 1$$')
      const privileges = (await db.query("SELECT has_function_privilege('anon','public.foundation_acl_probe()','EXECUTE') AS anon, has_function_privilege('authenticated','public.foundation_acl_probe()','EXECUTE') AS authenticated")).rows[0]
      assert.deepEqual(privileges, { anon: false, authenticated: false }, 'new functions require an explicit API grant')
      await db.query('GRANT EXECUTE ON FUNCTION public.foundation_acl_probe() TO authenticated')
      assert.equal((await db.query("SELECT has_function_privilege('authenticated','public.foundation_acl_probe()','EXECUTE') AS allowed")).rows[0].allowed, true)
    } finally { await db.query('ROLLBACK') }
    await t.test('an installation of the first public release that never finished is refused and left as it is', async () => {
      const ledger = () => query('SELECT version,digest FROM gugu_install.releases ORDER BY version')
      const complete = await ledger()
      await db.query('BEGIN')
      try {
        await db.query("DELETE FROM gugu_install.releases WHERE version<>'foundation-v1'")
        await db.query("UPDATE gugu_install.releases SET digest='first-foundation' WHERE version='foundation-v1'")
        await db.query("INSERT INTO gugu_install.releases(version,digest) VALUES('20261021100000_forum','x')")
        const unfinished = await ledger()
        await assert.rejects(installFoundation(query), /does not recognise the starting point of this database \(it has 1 of the 528 releases/)
        await assert.rejects(verifyInstalled(query), /does not recognise the starting point/)
        // The same with a server from a later foundation, which has none of them.
        await db.query("DELETE FROM gugu_install.releases WHERE version='20261021100000_forum'")
        await assert.rejects(verifyInstalled(query), error => /starting point/.test(error.message) && !/reset|empty/.test(error.message))
        await db.query("INSERT INTO gugu_install.releases(version,digest) VALUES('20261021100000_forum','x')")
        assert.deepEqual(await ledger(), unfinished)
      } finally { await db.query('ROLLBACK') }
      assert.deepEqual(await ledger(), complete)
    })
    await db.query('BEGIN')
    try {
      await db.query("UPDATE gugu_install.releases SET digest='different' WHERE version=$1", [releases[0].version])
      await assert.rejects(installReleases(query), /publish changes as a new release file/)
    } finally { await db.query('ROLLBACK') }
    await db.query('BEGIN')
    try {
      await db.query("INSERT INTO gugu_install.releases(version,digest) VALUES ('29991231000000_unknown','x')")
      await assert.rejects(installReleases(query), /does not know/)
    } finally { await db.query('ROLLBACK') }
    await db.query('BEGIN')
    try {
      await db.query('CREATE SCHEMA billing')
      await assert.rejects(installFoundation(query), /has an extension installed. Run setup with --extension/)
    } finally { await db.query('ROLLBACK') }
  } finally { await db.end() }
})
