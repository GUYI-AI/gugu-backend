-- Takes 20270101005940_agent_access back: chat.get_or_create_dm compares the agent's owner itself again, and the hook and
-- identity.directory are gone (a client that reads people from that view can no longer read them).
-- An extension that replaced hooks.agent_access must be rolled back first; what it allowed is refused afterwards.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL search_path = pg_catalog;
SELECT pg_advisory_xact_lock(hashtextextended('gugu:foundation-install:v1', 0));
DO $order$
BEGIN
    IF (SELECT max(version) FROM gugu_install.releases WHERE version <> 'foundation-v1')
        IS DISTINCT FROM '20270101005940_agent_access' THEN
        RAISE EXCEPTION 'Rollback requires 20270101005940_agent_access as the latest release';
    END IF;
END $order$;

DO $patch$
DECLARE
    fn regprocedure := 'chat.get_or_create_dm(text)';
    definition text := pg_get_functiondef(fn);
    change text[];
    acl aclitem[];
    permission record;
BEGIN
    FOREACH change SLICE 1 IN ARRAY ARRAY[
        [$from$AND hooks.agent_access(v_current_user_id, u.id) IS NOT TRUE$from$,
         $to$AND u.owner_user_id IS DISTINCT FROM v_current_user_id$to$],
        [$from$use the shared group' USING HINT = 'dm_agent_not_open';$from$,
         $to$use the shared group';$to$]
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

DROP VIEW identity.directory;
DROP FUNCTION identity.openable(text);
DELETE FROM identity.rate_functions WHERE function = 'identity.openable';
DROP FUNCTION hooks.agent_access(text, text);
DELETE FROM gugu_install.releases WHERE version = '20270101005940_agent_access';
COMMIT;
