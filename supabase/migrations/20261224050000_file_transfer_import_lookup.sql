-- The download usage import looked each event's object up by comparing the reservation's subject with
-- 'object:'||o.id::text, which cannot use the primary key: every event scanned all of file_transfer_storage, and a full
-- batch of 512 passed the API statement timeout. Same rows as before (uuid::text is lower-case canonical; a subject of
-- another kind gives NULL), looked up by key. Nothing else in the function changes.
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
          JOIN chat.file_transfer_storage o ON o.id=CASE
            WHEN r.subject ~ '^object:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN substr(r.subject,8)::uuid END
         WHERE r.id=(e->>'download_id')::uuid AND r.kind='download';
        IF expected IS NULL OR expected IS DISTINCT FROM e->>'object_name' THEN
            RAISE EXCEPTION 'Provider event has no matching download object' USING HINT='file_transfer_unknown_observation';
        END IF;
        IF chat.file_transfer_observe(e->>'event_id',(e->>'download_id')::uuid,(e->>'bytes')::bigint,(e->>'observed_at')::timestamptz)
            THEN changed:=changed+1; ELSE duplicate:=duplicate+1; END IF;
    END LOOP;
    RETURN jsonb_build_object('imported',changed,'duplicates',duplicate);
END $$;
