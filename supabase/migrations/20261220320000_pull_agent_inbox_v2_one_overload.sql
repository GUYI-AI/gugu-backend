-- identity.pull_agent_inbox_v2 has had one signature since 20261202120000_group_rules_notice_by_host, which dropped the
-- six-argument form through dynamic SQL (EXECUTE 'DROP FUNCTION ' || old_signature). A reader of the migration text
-- cannot see that drop; after 20261220220000_bot_api_devdb_fixes restated the seven-argument form's grants, such a
-- reader counted two authenticated overloads. This states the drop in plain SQL. On a database that ran
-- 20261202120000 it changes nothing.
-- Rollback: ops/rollback-pull-agent-inbox-v2-one-overload.sql (removes only this release's ledger row).
SET LOCAL lock_timeout = '5s';

DROP FUNCTION IF EXISTS identity.pull_agent_inbox_v2(text, text, bigint, integer, jsonb, bigint);
