-- One question, asked of the hook: may this person open this agent's private conversation? The default answers yes for
-- the agent's owner and no for everyone else, which is what chat.get_or_create_dm compared for itself before. An
-- extension may replace the hook. A client reads the same answer as `openable` in identity.directory, so it compares
-- no owner itself.
-- Rollback: ops/rollback-agent-access.sql
SET LOCAL lock_timeout = '5s';

CREATE FUNCTION hooks.agent_access(p_person text, p_agent text) RETURNS boolean
LANGUAGE plpgsql STABLE SET search_path = pg_catalog
AS $$
BEGIN
    RETURN EXISTS (SELECT 1 FROM identity.users u
      WHERE u.id = p_agent AND u.type = 'agent' AND u.owner_user_id = p_person);
END $$;
REVOKE ALL ON FUNCTION hooks.agent_access(text, text) FROM PUBLIC, anon, authenticated, service_role;

-- hooks.agent_access for the signed-in account itself.
CREATE FUNCTION identity.openable(p_agent text) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog
AS $$ SELECT hooks.agent_access(auth.uid()::text, p_agent) IS TRUE $$;
REVOKE ALL ON FUNCTION identity.openable(text) FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION identity.openable(text) TO authenticated;
SELECT identity.rate_limit('identity.openable', 'default');

-- What a client reads people from: identity.users as the signed-in account may read it (the view runs with the
-- reader's own column privileges and row rules), and `openable`. A computed column of the table itself would need the
-- privilege on every column, which nobody has.
CREATE VIEW identity.directory WITH (security_invoker = true) AS
 SELECT u.id, u.gugu_number, u.display_name, u.avatar, u.bio, u.type, u.owner_user_id, u.desired_status, u.removed_at,
    u.session_archived_at, u.session_lifecycle_revision, u.device_id, u.category, u.is_official, u.created_at,
    u.updated_at, u.onboarded_at, identity.openable(u.id) AS openable
   FROM identity.users u;
REVOKE ALL ON identity.directory FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON identity.directory TO authenticated;

-- Only the comparison and the refusal's hint change, in the installed definition, so what other releases put into the
-- function stays. Replacing it revokes its client grants (gg_revoke_public_execute_on_functions), so they are put back.
-- Anything but a plain true refuses. The hint lets a client recognise the refusal.
DO $patch$
DECLARE
    fn regprocedure := 'chat.get_or_create_dm(text)';
    definition text := pg_get_functiondef(fn);
    change text[];
    acl aclitem[];
    permission record;
BEGIN
    FOREACH change SLICE 1 IN ARRAY ARRAY[
        [$from$AND u.owner_user_id IS DISTINCT FROM v_current_user_id$from$,
         $to$AND hooks.agent_access(v_current_user_id, u.id) IS NOT TRUE$to$],
        [$from$use the shared group';$from$,
         $to$use the shared group' USING HINT = 'dm_agent_not_open';$to$]
    ] LOOP
        IF length(definition) - length(replace(definition, change[1], '')) <> length(change[1]) THEN
            RAISE EXCEPTION 'agent access: % does not read as expected at: %', fn, change[1];
        END IF;
        definition := replace(definition, change[1], change[2]);
    END LOOP;
    SELECT COALESCE(p.proacl, acldefault('f', p.proowner)) INTO acl FROM pg_proc p WHERE p.oid = fn;
    EXECUTE definition;
    FOR permission IN SELECT grantee, bool_or(is_grantable) AS grantable
      FROM aclexplode(acl) WHERE privilege_type = 'EXECUTE' GROUP BY grantee LOOP
        EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO %s%s', fn,
            CASE WHEN permission.grantee = 0 THEN 'PUBLIC' ELSE quote_ident(pg_get_userbyid(permission.grantee)) END,
            CASE WHEN permission.grantable THEN ' WITH GRANT OPTION' ELSE '' END);
    END LOOP;
END $patch$;
