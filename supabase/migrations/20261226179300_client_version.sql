-- Which client version this server supports. Setup writes it on every installation and upgrade, and clients update no
-- further than public.capabilities() says. A server without the row, as one whose clients are released with it, holds
-- nothing back.
-- Rollback: ops/rollback-client-version.sql
SET LOCAL lock_timeout = '5s';

CREATE TABLE gugu_install.client_version (
    singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
    version text NOT NULL CHECK (version ~ '^[0-9]+\.[0-9]+\.[0-9]+$')
);
REVOKE ALL ON gugu_install.client_version FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION public.capabilities() RETURNS jsonb
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $$
    SELECT jsonb_build_object(
        'release', (SELECT max(left(version, 14)) FROM gugu_install.releases WHERE version <> 'foundation-v1'),
        'capabilities', extension.names || ARRAY(
            -- array_position, because the hook may answer NULL or name one: <> ALL would then drop every row.
            SELECT c.name FROM gugu_install.capabilities c WHERE array_position(extension.names, c.name) IS NULL ORDER BY c.position),
        'max_client_version', (SELECT version FROM gugu_install.client_version))
    FROM (SELECT hooks.capabilities() AS names) extension
$$;
REVOKE ALL ON FUNCTION public.capabilities() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.capabilities() TO anon, authenticated;
