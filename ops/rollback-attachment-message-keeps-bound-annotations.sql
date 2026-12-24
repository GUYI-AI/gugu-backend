-- Rollback of 20261220200000_attachment_message_keeps_bound_annotations.sql: chat.attachment_message again binds the
-- annotations it is given, NULL included (body of 20261220090000, checked by md5).
BEGIN;
SET LOCAL lock_timeout = '5s';
SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('gugu:foundation-install:v1', 0));
DO $order$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM gugu_install.releases WHERE version = '20261220200000_attachment_message_keeps_bound_annotations')
       OR EXISTS (SELECT 1 FROM gugu_install.releases WHERE version <> 'foundation-v1' AND version > '20261220200000_attachment_message_keeps_bound_annotations') THEN
        RAISE EXCEPTION '20261220200000_attachment_message_keeps_bound_annotations rollback requires its release and no later release';
    END IF;
END $order$;

CREATE OR REPLACE FUNCTION chat.attachment_message(p_message_id text, p_chat_id text, p_sender_user_id text, p_to_user_ids text[],
    p_content text, p_reply_to_message_id text, p_thread_root_id text, p_is_thread_root boolean, p_is_whisper boolean,
    p_via_app text, p_item_id uuid, p_item_version integer, p_forwarded_from text, p_file_blob_id uuid, p_is_sticker boolean,
    p_send_group jsonb, p_annotations jsonb)
 RETURNS SETOF chat.messages_view
 LANGUAGE plpgsql
 SET search_path TO ''
AS $function$
DECLARE
    v_group JSONB := pg_catalog.jsonb_strip_nulls(COALESCE(p_send_group, '{}'::jsonb));
    sent chat.messages_view;
BEGIN
    IF v_group <> '{}'::jsonb AND (pg_catalog.jsonb_typeof(v_group->'id') IS DISTINCT FROM 'string'
        OR v_group->>'id' !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
        OR pg_catalog.jsonb_typeof(v_group->'size') IS DISTINCT FROM 'number' OR v_group->>'size' !~ '^[0-9]+$'
        OR (v_group->>'size')::numeric NOT BETWEEN 2 AND 10) THEN
        RAISE EXCEPTION USING HINT = 'send_group_invalid',
            MESSAGE = 'a send of several files names its group and how many files it holds (2 to 10), or neither';
    END IF;
    IF v_group <> '{}'::jsonb THEN
        PERFORM pg_catalog.set_config('chat.send_group_message', p_message_id, true);
        PERFORM pg_catalog.set_config('chat.send_group', (v_group->>'id') || ':' || (v_group->>'size'), true);
    END IF;
    PERFORM chat.message_annotations_bind(p_message_id, p_annotations);
    SELECT * INTO STRICT sent FROM chat.send_message_idempotent(
        p_message_id, p_chat_id, p_sender_user_id, p_to_user_ids, p_content, 'attachment',
        p_reply_to_message_id, p_thread_root_id, COALESCE(p_is_thread_root, false), COALESCE(p_is_whisper, false), p_via_app,
        p_item_id, p_item_version, p_forwarded_from, p_file_blob_id, COALESCE(p_is_sticker, false));
    PERFORM pg_catalog.set_config('chat.send_group_message', '', true);
    PERFORM pg_catalog.set_config('chat.send_group', '', true);
    PERFORM chat.message_annotations_bind(NULL, NULL);
    -- A replay is the same send only with the same comments.
    IF sent.annotations IS DISTINCT FROM p_annotations THEN
        RAISE EXCEPTION 'idempotency conflict for message %', p_message_id USING ERRCODE = '23505';
    END IF;
    RETURN NEXT sent;
END;
$function$;
REVOKE ALL ON FUNCTION chat.attachment_message(text,text,text,text[],text,text,text,boolean,boolean,text,uuid,integer,text,uuid,boolean,jsonb,jsonb) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION chat.attachment_message(text,text,text,text[],text,text,text,boolean,boolean,text,uuid,integer,text,uuid,boolean,jsonb,jsonb) TO authenticated;

DO $restored$
BEGIN
    IF pg_catalog.md5(pg_catalog.pg_get_functiondef('chat.attachment_message(text,text,text,text[],text,text,text,boolean,boolean,text,uuid,integer,text,uuid,boolean,jsonb,jsonb)'::regprocedure)) <> '0c546163ba62c730d36ba8ccc2f7d7f7' THEN
        RAISE EXCEPTION 'restored chat.attachment_message differs from the body installed before';
    END IF;
END $restored$;
DELETE FROM gugu_install.releases WHERE version = '20261220200000_attachment_message_keeps_bound_annotations';
NOTIFY pgrst, 'reload schema';
COMMIT;
