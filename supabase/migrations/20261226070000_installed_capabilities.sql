-- What this server runs is a fact of the installation, so it is kept as rows: setup declares a service here once it
-- answers. public.capabilities() reports what the extension's hook names, then the declared ones the hook did not name.
-- Setup used to declare the document service by renaming hooks.capabilities() and putting its own function in front. That
-- schema belongs to extensions, whose installers check it. Such a wrapper is taken off here and its service declared.
-- hooks.capabilities() stays for whoever runs the server and adds names of their own, as the documentation told them to.
-- Our installers and extensions do not use it: they declare rows.
-- Rollback: ops/rollback-installed-capabilities.sql
SET LOCAL lock_timeout = '5s';

CREATE TABLE gugu_install.capabilities (
    name text PRIMARY KEY CHECK (name ~ '^[a-z][a-z0-9_]*$'),
    position integer GENERATED ALWAYS AS IDENTITY
);
REVOKE ALL ON gugu_install.capabilities FROM PUBLIC, anon, authenticated, service_role;

DO $unwrap$
DECLARE
    wrapper text;
BEGIN
    IF to_regprocedure('hooks.capabilities_before_files()') IS NULL THEN RETURN; END IF;
    SELECT prosrc INTO STRICT wrapper FROM pg_proc WHERE oid = 'hooks.capabilities()'::regprocedure;
    -- Only setup's own text is taken off. People were told to edit this function, and names they added to it stay.
    IF wrapper = $body$ SELECT array_append(array_remove(hooks.capabilities_before_files(), 'collab_files'), 'collab_files') $body$ THEN
        INSERT INTO gugu_install.capabilities (name) VALUES ('collab_files');
        DROP FUNCTION hooks.capabilities();
        ALTER FUNCTION hooks.capabilities_before_files() RENAME TO capabilities;
    ELSIF wrapper NOT ILIKE '%capabilities_before_files%' THEN
        -- An extension has replaced the wrapper since. Its answer stands and nothing calls the older function.
        DROP FUNCTION hooks.capabilities_before_files();
    END IF;
END $unwrap$;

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
