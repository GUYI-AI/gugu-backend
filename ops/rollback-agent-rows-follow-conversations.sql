-- Puts the policy back as it was and drops the function. A policy statement locks Auth, Storage and Realtime tables on
-- Supabase: it waits 40 ms at most for each, then fails with 55P03 and changes nothing. Run it again.
BEGIN;
SET LOCAL lock_timeout = '40ms';
SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('gugu:foundation-install:v1', 0));
DO $order$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM gugu_install.releases WHERE version = '20261225104100_agent_rows_follow_conversations')
       OR EXISTS (SELECT 1 FROM gugu_install.releases WHERE version <> 'foundation-v1' AND version > '20261225104100_agent_rows_follow_conversations') THEN
        RAISE EXCEPTION '20261225104100_agent_rows_follow_conversations rollback requires its release and no later release';
    END IF;
END $order$;

-- Sign-ins and requests take these two before identity.users, the policy statement after it: take them first, or under
-- steady traffic each side holds what the other waits for and this never gets through.
LOCK TABLE auth.audit_log_entries, auth.users IN ACCESS EXCLUSIVE MODE;
ALTER POLICY users_select_all ON identity.users USING (true);
DROP FUNCTION identity.agent_visible(text);

DELETE FROM gugu_install.releases WHERE version = '20261225104100_agent_rows_follow_conversations';
COMMIT;
