-- The download usage import compares the reservation's subject with 'object:'||o.id::text again (a full scan per event).
BEGIN;
SET LOCAL lock_timeout = '5s';
SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('gugu:foundation-install:v1', 0));
DO $order$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM gugu_install.releases WHERE version = '20261224050000_file_transfer_import_lookup')
       OR EXISTS (SELECT 1 FROM gugu_install.releases WHERE version <> 'foundation-v1' AND version > '20261224050000_file_transfer_import_lookup') THEN
        RAISE EXCEPTION '20261224050000_file_transfer_import_lookup rollback requires its release and no later release';
    END IF;
END $order$;

CREATE OR REPLACE FUNCTION chat.file_transfer_import(p_events jsonb) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $$
DECLARE e jsonb; changed integer:=0; duplicate integer:=0; expected text;
BEGIN
    IF jsonb_typeof(p_events) IS DISTINCT FROM 'array' OR jsonb_array_length(p_events) NOT BETWEEN 1 AND 512 THEN
        RAISE EXCEPTION 'Invalid provider event batch';
    END IF;
    
    FOR e IN SELECT value FROM jsonb_array_elements(p_events) LOOP
        SELECT o.object_name INTO expected FROM chat.file_transfer_reservations r
          JOIN chat.file_transfer_storage o ON r.subject='object:'||o.id::text
         WHERE r.id=(e->>'download_id')::uuid AND r.kind='download';
        IF expected IS NULL OR expected IS DISTINCT FROM e->>'object_name' THEN
            RAISE EXCEPTION 'Provider event has no matching download object' USING HINT='file_transfer_unknown_observation';
        END IF;
        IF chat.file_transfer_observe(e->>'event_id',(e->>'download_id')::uuid,(e->>'bytes')::bigint,(e->>'observed_at')::timestamptz)
            THEN changed:=changed+1; ELSE duplicate:=duplicate+1; END IF;
    END LOOP;
    RETURN jsonb_build_object('imported',changed,'duplicates',duplicate);
END $$;

DELETE FROM gugu_install.releases WHERE version = '20261224050000_file_transfer_import_lookup';
COMMIT;
