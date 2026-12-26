-- Rollback of 20261226031500_search_by_verified_email.sql: a search for a full address matches the account whose profile
-- carries it, whether or not the address is verified.
BEGIN;
SET LOCAL lock_timeout = '5s';
SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('gugu:foundation-install:v1', 0));
DO $order$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM gugu_install.releases WHERE version = '20261226031500_search_by_verified_email')
       OR EXISTS (SELECT 1 FROM gugu_install.releases WHERE version <> 'foundation-v1' AND version > '20261226031500_search_by_verified_email') THEN
        RAISE EXCEPTION '20261226031500_search_by_verified_email rollback requires its release and no later release';
    END IF;
END $order$;

DO $patch$
DECLARE
    body text := pg_get_functiondef('identity.search_users(text)'::regprocedure);
    old text := $old$            OR (v_email AND (u.id IN (SELECT a.id::text FROM auth.users a
                    WHERE a.email = lower(v_q) AND a.is_sso_user = false AND a.email_confirmed_at IS NOT NULL)
                OR u.id = ANY (v_also)))
$old$;
    new text := $new$            OR (v_email AND (lower(u.email) = lower(v_q) OR u.id = ANY (v_also)))
$new$;
BEGIN
    IF length(body) - length(replace(body, old, '')) <> length(old) THEN
        RAISE EXCEPTION 'search by verified email: identity.search_users(text) differs from what this release installed';
    END IF;
    EXECUTE replace(body, old, new);
END $patch$;

REVOKE ALL ON FUNCTION identity.search_users(text) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION identity.search_users(text) TO authenticated;
DELETE FROM gugu_install.releases WHERE version = '20261226031500_search_by_verified_email';
COMMIT;
