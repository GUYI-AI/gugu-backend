-- Rollback of 20261225134000_sandbox_rule_required.sql: only the account's own setting turns the sandbox rule on again.
-- Roll the extension back first. Clients that read identity.sandbox_rule_required() find it gone.
BEGIN;
SET LOCAL lock_timeout = '5s';
SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('gugu:foundation-install:v1', 0));
DO $order$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM gugu_install.releases WHERE version = '20261225134000_sandbox_rule_required')
       OR EXISTS (SELECT 1 FROM gugu_install.releases WHERE version <> 'foundation-v1' AND version > '20261225134000_sandbox_rule_required') THEN
        RAISE EXCEPTION '20261225134000_sandbox_rule_required rollback requires its release and no later release';
    END IF;
END $order$;

CREATE OR REPLACE FUNCTION identity.sandbox_rule_on(p_actor text) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO ''
AS $$
    SELECT COALESCE((
        SELECT s.config -> 'sandbox_rule' = 'true'::jsonb
          FROM identity.users u
          JOIN identity.user_settings s ON s.user_id = COALESCE(u.owner_user_id, u.id) AND s.scope = 'user'
         WHERE u.id = p_actor), false);
$$;
REVOKE ALL ON FUNCTION identity.sandbox_rule_on(text) FROM PUBLIC, anon, authenticated, service_role;

DROP FUNCTION identity.sandbox_rule_required();
DROP FUNCTION hooks.sandbox_rule_required(text);
DELETE FROM gugu_install.releases WHERE version = '20261225134000_sandbox_rule_required';
COMMIT;
