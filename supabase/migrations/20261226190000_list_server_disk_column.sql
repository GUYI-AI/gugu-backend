-- Servers write their disk bytes to identity.gugu_devices.server_disk, not into capabilities (gugu-dev#2840 step 3).
-- The device list is read through this function, by older desktops too, so it carries the column under the same key.
-- capabilities.tunnel_active_at stays where the cloud-computer controller reads it.
-- Rollback in ops/rollback-list-server-disk-column.sql.
SET LOCAL lock_timeout = '5s';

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
    WHEN $1.server_disk IS NOT NULL AND jsonb_typeof($1.capabilities) = 'object'
    THEN listed.capabilities || jsonb_build_object('server_disk', $1.server_disk)
    ELSE listed.capabilities
  END
  FROM (SELECT CASE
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
  END AS capabilities) AS listed
$_$;
$definition$;
    -- The routine replacement guard removes the client's execute grant.
    GRANT EXECUTE ON FUNCTION identity.device_list_capabilities(identity.gugu_devices) TO authenticated;
    IF (SELECT proacl FROM pg_proc WHERE oid = target) IS DISTINCT FROM grants THEN
        RAISE EXCEPTION 'Unexpected permission change on %', target;
    END IF;
END $replace$;
