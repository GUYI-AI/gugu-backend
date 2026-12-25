-- Rollback of 20261225101500_expert_account_live.sql: expert_account as before.
BEGIN;
SET LOCAL lock_timeout = '5s';
SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('gugu:foundation-install:v1', 0));
DO $order$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM gugu_install.releases WHERE version = '20261225101500_expert_account_live')
       OR EXISTS (SELECT 1 FROM gugu_install.releases WHERE version <> 'foundation-v1' AND version > '20261225101500_expert_account_live') THEN
        RAISE EXCEPTION '20261225101500_expert_account_live rollback requires its release and no later release';
    END IF;
END $order$;

CREATE OR REPLACE FUNCTION identity.expert_account() RETURNS text
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO ''
    AS $$
    SELECT COALESCE(u.owner_user_id, u.id) FROM identity.users u WHERE u.id = (SELECT auth.uid())::text
$$;
REVOKE ALL ON FUNCTION identity.expert_account() FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION identity.expert_account() TO authenticated;

DELETE FROM gugu_install.releases WHERE version = '20261225101500_expert_account_live';
NOTIFY pgrst, 'reload schema';
COMMIT;
