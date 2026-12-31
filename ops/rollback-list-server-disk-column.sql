-- Takes 20261226190000_list_server_disk_column back.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL search_path = pg_catalog;
SELECT pg_advisory_xact_lock(hashtextextended('gugu:foundation-install:v1', 0));
DO $order$
BEGIN
    IF (SELECT max(version) FROM gugu_install.releases WHERE version <> 'foundation-v1')
        IS DISTINCT FROM '20261226190000_list_server_disk_column' THEN
        RAISE EXCEPTION 'Rollback requires 20261226190000_list_server_disk_column as the latest release';
    END IF;
END $order$;

DO $replace$
DECLARE
    target constant regprocedure := 'identity.device_list_capabilities(identity.gugu_devices)'::regprocedure;
    grants aclitem[] := (SELECT proacl FROM pg_proc WHERE oid = target);
BEGIN
    EXECUTE $definition$
CREATE OR REPLACE FUNCTION identity.device_list_capabilities(identity.gugu_devices) RETURNS jsonb
    LANGUAGE sql STABLE
    SET search_path TO ''
    AS $_$
  SELECT CASE
    WHEN jsonb_typeof($1.capabilities #> '{actions,actions}') = 'array'
    THEN jsonb_set(
      $1.capabilities,
      '{actions,actions}',
      COALESCE((
        SELECT jsonb_agg(
          entry.value - 'description' - 'input_schema'
          ORDER BY entry.ordinality
        )
        FROM jsonb_array_elements($1.capabilities #> '{actions,actions}')
          WITH ORDINALITY AS entry(value, ordinality)
      ), '[]'::jsonb),
      false
    )
    ELSE $1.capabilities
  END
$_$;
$definition$;
    -- The routine replacement guard removes the client's execute grant.
    GRANT EXECUTE ON FUNCTION identity.device_list_capabilities(identity.gugu_devices) TO authenticated;
    IF (SELECT proacl FROM pg_proc WHERE oid = target) IS DISTINCT FROM grants THEN
        RAISE EXCEPTION 'Unexpected permission change on %', target;
    END IF;
END $replace$;

DELETE FROM gugu_install.releases WHERE version = '20261226190000_list_server_disk_column';
COMMIT;
