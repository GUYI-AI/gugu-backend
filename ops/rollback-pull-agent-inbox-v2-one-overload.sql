-- Rollback of 20261220320000_pull_agent_inbox_v2_one_overload.sql: the release changed nothing on a database that ran
-- 20261202120000_group_rules_notice_by_host (the six-argument form was already gone), so there is nothing to restore.
-- Only its ledger row is removed.
BEGIN;
SET LOCAL lock_timeout = '5s';
SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('gugu:foundation-install:v1', 0));
DO $order$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM gugu_install.releases WHERE version = '20261220320000_pull_agent_inbox_v2_one_overload')
       OR EXISTS (SELECT 1 FROM gugu_install.releases WHERE version <> 'foundation-v1' AND version > '20261220320000_pull_agent_inbox_v2_one_overload') THEN
        RAISE EXCEPTION '20261220320000_pull_agent_inbox_v2_one_overload rollback requires its release and no later release';
    END IF;
END $order$;
DELETE FROM gugu_install.releases WHERE version = '20261220320000_pull_agent_inbox_v2_one_overload';
COMMIT;
