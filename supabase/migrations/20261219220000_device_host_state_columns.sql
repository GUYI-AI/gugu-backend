-- A server's disk bytes and last tunnel traffic are state that changes on most heartbeats, not
-- something the machine can do. Inside capabilities they made every server beat a full
-- re-registration (the large request bodies behind the intermittent register 502s) and every
-- tunnel_active_at change published an account revision. They get their own columns, written
-- with presence (GUYI-AI/gugu-dev#2840).
--
-- @@@host-state-copy - transition window. Servers up to the release that writes the columns
-- still put both keys in capabilities, and the production cloud controller still reads
-- capabilities.tunnel_active_at. So gugu_devices_copy_host_state COPIES the keys into the columns
-- and leaves capabilities unchanged: until it is retired the database holds the value twice,
-- written only by this trigger, and every reader reads one place. Copy -> move -> drop, each with
-- its written condition: GUYI-AI/gugu-dev#2841.
SET LOCAL lock_timeout = '5s';

ALTER TABLE identity.gugu_devices
    ADD COLUMN server_disk jsonb CONSTRAINT gugu_devices_server_disk_object
        CHECK (server_disk IS NULL OR jsonb_typeof(server_disk) = 'object'),
    ADD COLUMN tunnel_active_at timestamptz;
COMMENT ON COLUMN identity.gugu_devices.server_disk IS
    'Server host disk {free_bytes,total_bytes}, written with presence. While gugu_devices_copy_host_state exists it is also copied from capabilities.server_disk (gugu-dev#2841).';
COMMENT ON COLUMN identity.gugu_devices.tunnel_active_at IS
    'Last real tunnel traffic on a server host, written with presence. While gugu_devices_copy_host_state exists it is also copied from capabilities.tunnel_active_at (gugu-dev#2841).';

CREATE FUNCTION identity.gugu_devices_copy_host_state() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog AS $$
BEGIN
    -- Only a key the capabilities write carries, and only when it changed: a presence write of the
    -- column itself is never overwritten by an unchanged capabilities value.
    IF jsonb_typeof(NEW.capabilities) IS DISTINCT FROM 'object' THEN
        RETURN NEW;
    END IF;
    IF NEW.capabilities ? 'server_disk' AND (TG_OP = 'INSERT'
        OR NEW.capabilities->'server_disk' IS DISTINCT FROM OLD.capabilities->'server_disk') THEN
        NEW.server_disk := CASE WHEN jsonb_typeof(NEW.capabilities->'server_disk') = 'object'
            THEN NEW.capabilities->'server_disk' END;
    END IF;
    IF NEW.capabilities ? 'tunnel_active_at' AND (TG_OP = 'INSERT'
        OR NEW.capabilities->'tunnel_active_at' IS DISTINCT FROM OLD.capabilities->'tunnel_active_at') THEN
        NEW.tunnel_active_at := CASE WHEN jsonb_typeof(NEW.capabilities->'tunnel_active_at') = 'string'
            AND pg_input_is_valid(NEW.capabilities->>'tunnel_active_at', 'timestamptz')
            THEN (NEW.capabilities->>'tunnel_active_at')::timestamptz END;
    END IF;
    RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION identity.gugu_devices_copy_host_state() FROM PUBLIC, anon, authenticated, service_role;

-- Backfill before the trigger exists, with the row triggers off: this rewrites no visible column,
-- so it must neither publish revisions nor run the removal / closure / limit guards.
DO $enabled$
DECLARE odd text;
BEGIN
    SELECT string_agg(tgname || ' (' || tgenabled::text || ')', ', ' ORDER BY tgname) INTO odd
      FROM pg_trigger WHERE tgrelid = 'identity.gugu_devices'::regclass AND NOT tgisinternal AND tgenabled <> 'O';
    IF odd IS NOT NULL THEN
        RAISE EXCEPTION 'identity.gugu_devices has triggers not in mode O: %; this release would reset them', odd;
    END IF;
END $enabled$;
ALTER TABLE identity.gugu_devices DISABLE TRIGGER USER;
UPDATE identity.gugu_devices SET
    server_disk = CASE WHEN jsonb_typeof(capabilities->'server_disk') = 'object' THEN capabilities->'server_disk' END,
    tunnel_active_at = CASE WHEN jsonb_typeof(capabilities->'tunnel_active_at') = 'string'
        AND pg_input_is_valid(capabilities->>'tunnel_active_at', 'timestamptz')
        THEN (capabilities->>'tunnel_active_at')::timestamptz END
    WHERE jsonb_typeof(capabilities) = 'object' AND (capabilities ? 'server_disk' OR capabilities ? 'tunnel_active_at');
ALTER TABLE identity.gugu_devices ENABLE TRIGGER USER;

CREATE TRIGGER gugu_devices_copy_host_state BEFORE INSERT OR UPDATE OF capabilities ON identity.gugu_devices
    FOR EACH ROW EXECUTE FUNCTION identity.gugu_devices_copy_host_state();

-- Revisions: both keys leave the capabilities comparison. The 1 GiB low-disk crossing is read from
-- the column; tunnel_active_at publishes nothing (no account-visible surface reads it).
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
    OR (CASE WHEN jsonb_typeof(OLD.capabilities) = 'object' THEN OLD.capabilities - 'server_disk' - 'tunnel_active_at' ELSE OLD.capabilities END)
       IS DISTINCT FROM
       (CASE WHEN jsonb_typeof(NEW.capabilities) = 'object' THEN NEW.capabilities - 'server_disk' - 'tunnel_active_at' ELSE NEW.capabilities END)
    OR COALESCE(OLD.capabilities->>'host_kind' = 'server' AND OLD.server_disk @? '$ ? (
          @.free_bytes.type() == "number" && @.total_bytes.type() == "number"
          && @.free_bytes >= 0 && @.total_bytes > 0
          && @.free_bytes <= @.total_bytes
          && @.free_bytes < 1073741824)', false)
       IS DISTINCT FROM
       COALESCE(NEW.capabilities->>'host_kind' = 'server' AND NEW.server_disk @? '$ ? (
          @.free_bytes.type() == "number" && @.total_bytes.type() == "number"
          && @.free_bytes >= 0 && @.total_bytes > 0
          && @.free_bytes <= @.total_bytes
          && @.free_bytes < 1073741824)', false)
    OR OLD.session_digest IS DISTINCT FROM NEW.session_digest
)
EXECUTE FUNCTION identity.publish_device_revision();

-- Registration accepts the two fields beside capabilities, so a registering beat of a server that
-- writes the columns sets them in the same statement. Absent keys keep the stored value, as
-- session_digest does; a reservation carries neither.
DO $registration$
DECLARE definition text; acl aclitem[]; edit text[];
BEGIN
    SELECT proacl INTO acl FROM pg_proc WHERE oid = 'identity.register_gugu_device(jsonb)'::regprocedure;
    SELECT pg_get_functiondef('identity.register_gugu_device(jsonb)'::regprocedure) INTO definition;
    FOREACH edit SLICE 1 IN ARRAY ARRAY[
        ARRAY[$b$'capabilities','session_digest','reserve_only']) THEN$b$,
              $r$'capabilities','session_digest','reserve_only','server_disk','tunnel_active_at']) THEN$r$],
        ARRAY[$b$       OR (p_device ? 'session_digest' AND jsonb_typeof(p_device->'session_digest') IS DISTINCT FROM 'array') THEN$b$,
              $r$       OR (p_device ? 'session_digest' AND jsonb_typeof(p_device->'session_digest') IS DISTINCT FROM 'array')
       OR (p_device ? 'server_disk' AND jsonb_typeof(p_device->'server_disk') NOT IN ('object','null'))
       OR (p_device ? 'tunnel_active_at' AND jsonb_typeof(p_device->'tunnel_active_at') NOT IN ('string','null'))
       OR (jsonb_typeof(p_device->'tunnel_active_at') = 'string'
           AND NOT pg_input_is_valid(p_device->>'tunnel_active_at','timestamptz')) THEN$r$],
        ARRAY[$b$           OR (p_device ? 'session_digest' AND p_device->'session_digest'<>'[]'::jsonb) THEN$b$,
              $r$           OR (p_device ? 'session_digest' AND p_device->'session_digest'<>'[]'::jsonb)
           OR p_device ? 'server_disk' OR p_device ? 'tunnel_active_at' THEN$r$],
        ARRAY[$b$capabilities=caps,session_digest=CASE WHEN p_device ? 'session_digest'$b$,
              $r$server_disk=CASE WHEN p_device ? 'server_disk'
                        THEN NULLIF(p_device->'server_disk','null'::jsonb) ELSE d.server_disk END,
                    tunnel_active_at=CASE WHEN p_device ? 'tunnel_active_at'
                        THEN (p_device->>'tunnel_active_at')::timestamptz ELSE d.tunnel_active_at END,
                    capabilities=caps,session_digest=CASE WHEN p_device ? 'session_digest'$r$],
        ARRAY[$b$last_seen_at,updated_at,capabilities,session_digest)$b$,
              $r$last_seen_at,updated_at,capabilities,session_digest,server_disk,tunnel_active_at)$r$],
        ARRAY[$b$clock_timestamp(),clock_timestamp(),caps,COALESCE(p_device->'session_digest','[]'::jsonb))$b$,
              $r$clock_timestamp(),clock_timestamp(),caps,COALESCE(p_device->'session_digest','[]'::jsonb),
            NULLIF(p_device->'server_disk','null'::jsonb),(p_device->>'tunnel_active_at')::timestamptz)$r$]
    ] LOOP
        IF length(definition) - length(replace(definition, edit[1], '')) <> length(edit[1]) THEN
            RAISE EXCEPTION 'Unexpected atomic registration predecessor: %', edit[1];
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
NOTIFY pgrst, 'reload schema';
