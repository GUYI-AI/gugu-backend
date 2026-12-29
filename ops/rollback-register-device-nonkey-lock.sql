-- Restore the preceding lookup lock only while this is the latest release.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL search_path = pg_catalog;
SELECT pg_advisory_xact_lock(hashtextextended('gugu:foundation-install:v1', 0));
DO $order$
BEGIN
    IF (SELECT max(version) FROM gugu_install.releases WHERE version <> 'foundation-v1')
        IS DISTINCT FROM '20261226187600_register_device_nonkey_lock' THEN
        RAISE EXCEPTION 'Rollback requires 20261226187600_register_device_nonkey_lock as the latest release';
    END IF;
END $order$;

DO $edit$
DECLARE
    target constant regprocedure := 'identity.register_gugu_device(jsonb)'::regprocedure;
    prior constant text := $old$AND d.tier=p_device->>'tier' FOR NO KEY UPDATE;$old$;
    updated constant text := $new$AND d.tier=p_device->>'tier' FOR UPDATE;$new$;
    definition text := pg_get_functiondef(target);
    grants aclitem[] := (SELECT proacl FROM pg_proc WHERE oid = target);
BEGIN
    IF length(definition) - length(replace(definition, prior, '')) <> length(prior) THEN
        RAISE EXCEPTION 'Unexpected definition of %', target;
    END IF;
    EXECUTE replace(definition, prior, updated);
    -- The routine replacement guard removes the client's execute grant.
    GRANT EXECUTE ON FUNCTION identity.register_gugu_device(jsonb) TO authenticated;
    IF (SELECT proacl FROM pg_proc WHERE oid = target) IS DISTINCT FROM grants THEN
        RAISE EXCEPTION 'Unexpected permission change on %', target;
    END IF;
END $edit$;

DELETE FROM gugu_install.releases WHERE version = '20261226187600_register_device_nonkey_lock';
COMMIT;
