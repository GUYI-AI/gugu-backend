-- The account whose experts a caller reads and changes: a caller that is still one of its identities. experts_as,
-- save_expert and remove_expert already ask that; now everything that asks expert_account does (the read policies and
-- set_expert_avatar among them).
--
-- Rollback: ops/rollback-expert-account-live.sql
SET LOCAL lock_timeout = '5s';

CREATE OR REPLACE FUNCTION identity.expert_account() RETURNS text
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO ''
    AS $$
    SELECT COALESCE(u.owner_user_id, u.id) FROM identity.users u WHERE u.id = (SELECT auth.uid())::text AND u.removed_at IS NULL
$$;
-- Replacing a function closes it to API roles.
REVOKE ALL ON FUNCTION identity.expert_account() FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION identity.expert_account() TO authenticated;
