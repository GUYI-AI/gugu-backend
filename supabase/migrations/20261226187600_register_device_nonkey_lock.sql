-- The existing device registration updates non-key fields only. Serialize
-- competing registrations and deletes while allowing a message to hold
-- FOR KEY SHARE on the unchanged device identity.
-- Rollback in ops/rollback-register-device-nonkey-lock.sql.
SET LOCAL search_path = pg_catalog;

DO $edit$
DECLARE
    target constant regprocedure := 'identity.register_gugu_device(jsonb)'::regprocedure;
    prior constant text := $old$AND d.tier=p_device->>'tier' FOR UPDATE;$old$;
    updated constant text := $new$AND d.tier=p_device->>'tier' FOR NO KEY UPDATE;$new$;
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
