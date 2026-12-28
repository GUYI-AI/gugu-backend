-- Rollback of 20261226179300_client_version.sql. Clients of this server are no longer held at a version.
BEGIN;
SET LOCAL lock_timeout = '5s';
SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('gugu:foundation-install:v1', 0));
DO $order$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM gugu_install.releases WHERE version = '20261226179300_client_version')
       OR EXISTS (SELECT 1 FROM gugu_install.releases WHERE version <> 'foundation-v1' AND version > '20261226179300_client_version') THEN
        RAISE EXCEPTION '20261226179300_client_version rollback requires its release and no later release';
    END IF;
END $order$;

CREATE OR REPLACE FUNCTION public.capabilities() RETURNS jsonb
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $$
    SELECT jsonb_build_object(
        'release', (SELECT max(left(version, 14)) FROM gugu_install.releases WHERE version <> 'foundation-v1'),
        'capabilities', extension.names || ARRAY(
            -- array_position, because the hook may answer NULL or name one: <> ALL would then drop every row.
            SELECT c.name FROM gugu_install.capabilities c WHERE array_position(extension.names, c.name) IS NULL ORDER BY c.position))
    FROM (SELECT hooks.capabilities() AS names) extension
$$;
REVOKE ALL ON FUNCTION public.capabilities() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.capabilities() TO anon, authenticated;

DROP TABLE gugu_install.client_version;
DELETE FROM gugu_install.releases WHERE version = '20261226179300_client_version';
COMMIT;
