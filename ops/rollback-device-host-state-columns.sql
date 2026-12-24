-- Rollback of 20261219220000_device_host_state_columns: registration without the two fields, the revision trigger of
-- 20261107040000, no copy trigger, no columns. Servers that still write capabilities keep working; a server that
-- writes only the columns loses its disk and tunnel state until it is downgraded.
BEGIN;
SET LOCAL lock_timeout = '5s';
SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('gugu:foundation-install:v1', 0));
DO $order$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM gugu_install.releases WHERE version = '20261219220000_device_host_state_columns')
       OR EXISTS (SELECT 1 FROM gugu_install.releases WHERE version <> 'foundation-v1' AND version > '20261219220000_device_host_state_columns') THEN
        RAISE EXCEPTION '20261219220000_device_host_state_columns rollback requires its release and no later release';
    END IF;
END $order$;

-- Triggers and columns of identity.gugu_devices are dropped below: whatever this transaction deferred on it fires now.
SET CONSTRAINTS ALL IMMEDIATE;

DO $registration$
DECLARE definition text; acl aclitem[]; edit text[];
BEGIN
    SELECT proacl INTO acl FROM pg_proc WHERE oid = 'identity.register_gugu_device(jsonb)'::regprocedure;
    SELECT pg_get_functiondef('identity.register_gugu_device(jsonb)'::regprocedure) INTO definition;
    -- [release text, predecessor text], undone in reverse order of the release.
    FOREACH edit SLICE 1 IN ARRAY ARRAY[
        ARRAY[$r$clock_timestamp(),clock_timestamp(),caps,COALESCE(p_device->'session_digest','[]'::jsonb),
            NULLIF(p_device->'server_disk','null'::jsonb),(p_device->>'tunnel_active_at')::timestamptz)$r$,
              $b$clock_timestamp(),clock_timestamp(),caps,COALESCE(p_device->'session_digest','[]'::jsonb))$b$],
        ARRAY[$r$last_seen_at,updated_at,capabilities,session_digest,server_disk,tunnel_active_at)$r$,
              $b$last_seen_at,updated_at,capabilities,session_digest)$b$],
        ARRAY[$r$server_disk=CASE WHEN p_device ? 'server_disk'
                        THEN NULLIF(p_device->'server_disk','null'::jsonb) ELSE d.server_disk END,
                    tunnel_active_at=CASE WHEN p_device ? 'tunnel_active_at'
                        THEN (p_device->>'tunnel_active_at')::timestamptz ELSE d.tunnel_active_at END,
                    capabilities=caps,session_digest=CASE WHEN p_device ? 'session_digest'$r$,
              $b$capabilities=caps,session_digest=CASE WHEN p_device ? 'session_digest'$b$],
        ARRAY[$r$           OR (p_device ? 'session_digest' AND p_device->'session_digest'<>'[]'::jsonb)
           OR p_device ? 'server_disk' OR p_device ? 'tunnel_active_at' THEN$r$,
              $b$           OR (p_device ? 'session_digest' AND p_device->'session_digest'<>'[]'::jsonb) THEN$b$],
        ARRAY[$r$       OR (p_device ? 'session_digest' AND jsonb_typeof(p_device->'session_digest') IS DISTINCT FROM 'array')
       OR (p_device ? 'server_disk' AND jsonb_typeof(p_device->'server_disk') NOT IN ('object','null'))
       OR (p_device ? 'tunnel_active_at' AND jsonb_typeof(p_device->'tunnel_active_at') NOT IN ('string','null'))
       OR (jsonb_typeof(p_device->'tunnel_active_at') = 'string'
           AND NOT pg_input_is_valid(p_device->>'tunnel_active_at','timestamptz')) THEN$r$,
              $b$       OR (p_device ? 'session_digest' AND jsonb_typeof(p_device->'session_digest') IS DISTINCT FROM 'array') THEN$b$],
        ARRAY[$r$'capabilities','session_digest','reserve_only','server_disk','tunnel_active_at']) THEN$r$,
              $b$'capabilities','session_digest','reserve_only']) THEN$b$]
    ] LOOP
        IF length(definition) - length(replace(definition, edit[1], '')) <> length(edit[1]) THEN
            RAISE EXCEPTION 'Unexpected device host state registration: %', edit[1];
        END IF;
        definition := replace(definition, edit[1], edit[2]);
    END LOOP;
    EXECUTE definition;
    ALTER FUNCTION identity.register_gugu_device(jsonb) OWNER TO postgres;
    REVOKE ALL ON FUNCTION identity.register_gugu_device(jsonb) FROM PUBLIC, anon, authenticated, service_role;
    GRANT EXECUTE ON FUNCTION identity.register_gugu_device(jsonb) TO authenticated;
    IF (SELECT proacl FROM pg_proc WHERE oid = 'identity.register_gugu_device(jsonb)'::regprocedure) IS DISTINCT FROM acl THEN
        RAISE EXCEPTION 'Atomic registration grants changed';
    END IF;
END $registration$;

DROP TRIGGER gugu_devices_publish_account_revision_on_visible_update ON identity.gugu_devices;
CREATE TRIGGER gugu_devices_publish_account_revision_on_visible_update
AFTER UPDATE ON identity.gugu_devices
FOR EACH ROW WHEN (
    OLD.status IS DISTINCT FROM NEW.status
    OR OLD.label IS DISTINCT FROM NEW.label
    OR OLD.hostname IS DISTINCT FROM NEW.hostname
    OR OLD.platform IS DISTINCT FROM NEW.platform
    OR OLD.tier IS DISTINCT FROM NEW.tier
    OR OLD.machine_id IS DISTINCT FROM NEW.machine_id
    OR (CASE WHEN jsonb_typeof(OLD.capabilities) = 'object' THEN OLD.capabilities - 'server_disk' ELSE OLD.capabilities END)
       IS DISTINCT FROM
       (CASE WHEN jsonb_typeof(NEW.capabilities) = 'object' THEN NEW.capabilities - 'server_disk' ELSE NEW.capabilities END)
    OR (OLD.capabilities @? '$ ? (
          @.host_kind == "server"
          && @.server_disk.type() == "object"
          && @.server_disk.free_bytes.type() == "number" && @.server_disk.total_bytes.type() == "number"
          && @.server_disk.free_bytes >= 0 && @.server_disk.total_bytes > 0
          && @.server_disk.free_bytes <= @.server_disk.total_bytes
          && @.server_disk.free_bytes < 1073741824)')
       IS DISTINCT FROM
       (NEW.capabilities @? '$ ? (
          @.host_kind == "server"
          && @.server_disk.type() == "object"
          && @.server_disk.free_bytes.type() == "number" && @.server_disk.total_bytes.type() == "number"
          && @.server_disk.free_bytes >= 0 && @.server_disk.total_bytes > 0
          && @.server_disk.free_bytes <= @.server_disk.total_bytes
          && @.server_disk.free_bytes < 1073741824)')
    OR OLD.session_digest IS DISTINCT FROM NEW.session_digest
)
EXECUTE FUNCTION identity.publish_device_revision();

DROP TRIGGER gugu_devices_copy_host_state ON identity.gugu_devices;
DROP FUNCTION identity.gugu_devices_copy_host_state();
ALTER TABLE identity.gugu_devices DROP COLUMN server_disk, DROP COLUMN tunnel_active_at;
DELETE FROM gugu_install.releases WHERE version = '20261219220000_device_host_state_columns';
NOTIFY pgrst, 'reload schema';
COMMIT;
