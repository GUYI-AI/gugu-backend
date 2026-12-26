-- Rollback of 20261226070000_installed_capabilities.sql. A declared document service goes back into the wrapper that the
-- setup of that time made, so clients keep it. Any other declared capability has no earlier place: the extension that
-- declared it must be rolled back first.
BEGIN;
SET LOCAL lock_timeout = '5s';
SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('gugu:foundation-install:v1', 0));
DO $order$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM gugu_install.releases WHERE version = '20261226070000_installed_capabilities')
       OR EXISTS (SELECT 1 FROM gugu_install.releases WHERE version <> 'foundation-v1' AND version > '20261226070000_installed_capabilities') THEN
        RAISE EXCEPTION '20261226070000_installed_capabilities rollback requires its release and no later release';
    END IF;
    IF EXISTS (SELECT 1 FROM gugu_install.capabilities WHERE name <> 'collab_files') THEN
        RAISE EXCEPTION 'An extension declares capabilities here; roll it back first';
    END IF;
END $order$;

CREATE OR REPLACE FUNCTION public.capabilities() RETURNS jsonb
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $$
    SELECT jsonb_build_object('release', max(left(version, 14)), 'capabilities', hooks.capabilities())
    FROM gugu_install.releases WHERE version <> 'foundation-v1'
$$;
REVOKE ALL ON FUNCTION public.capabilities() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.capabilities() TO anon, authenticated;

DO $wrap$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM gugu_install.capabilities) OR 'collab_files' = ANY (hooks.capabilities()) THEN RETURN; END IF;
    ALTER FUNCTION hooks.capabilities() RENAME TO capabilities_before_files;
    CREATE FUNCTION hooks.capabilities() RETURNS text[]
    LANGUAGE sql STABLE SET search_path = pg_catalog
    AS $body$ SELECT array_append(array_remove(hooks.capabilities_before_files(), 'collab_files'), 'collab_files') $body$;
    REVOKE ALL ON FUNCTION hooks.capabilities() FROM PUBLIC, anon, authenticated, service_role;
END $wrap$;

DROP TABLE gugu_install.capabilities;
DELETE FROM gugu_install.releases WHERE version = '20261226070000_installed_capabilities';
COMMIT;
