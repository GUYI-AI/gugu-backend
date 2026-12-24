-- chat.attachment_message keeps the annotations a caller bound to the message it sends.
--
-- Since 20261220090000 a share, a forward and a device's publication send their message through chat.attachment_message,
-- and pass it no annotations (NULL). It bound that NULL to the message before inserting it, overwriting what the caller
-- had bound with chat.message_annotations_bind (granted to authenticated for exactly this, 20261124090000): a shared or
-- forwarded file lost its comments, which the send it replaced kept. With annotations bound but none given, the
-- idempotency check also compared the stored comments with NULL.
--
-- Given no annotations, attachment_message now takes the ones bound to this very message id, and checks a replay
-- against those; given annotations (attachment_commit), it uses them as before. Nothing else changes. Body otherwise
-- that of 20261220090000 (pg_get_functiondef md5 0c546163ba62c730d36ba8ccc2f7d7f7); grants as 20261220090000 set them.
-- Rollback: ops/rollback-attachment-message-keeps-bound-annotations.sql.
SET LOCAL lock_timeout = '5s';

DO $expect$
BEGIN
    IF pg_catalog.md5(pg_catalog.pg_get_functiondef('chat.attachment_message(text,text,text,text[],text,text,text,boolean,boolean,text,uuid,integer,text,uuid,boolean,jsonb,jsonb)'::regprocedure)) <> '0c546163ba62c730d36ba8ccc2f7d7f7' THEN
        RAISE EXCEPTION 'chat.attachment_message is not the body this release replaces';
    END IF;
END $expect$;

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
    -- @@@bound-annotations - no annotations given: the ones the caller bound to this message (message_annotations_bind)
    -- before a share, a forward or a device's publication, as the send these replaced kept them.
    v_annotations JSONB := COALESCE(p_annotations, CASE
        WHEN pg_catalog.current_setting('chat.annotations_message', true) = p_message_id
         AND NULLIF(pg_catalog.current_setting('chat.annotations', true), '') IS NOT NULL
        THEN pg_catalog.current_setting('chat.annotations', true)::jsonb END);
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
    PERFORM chat.message_annotations_bind(p_message_id, v_annotations);
    SELECT * INTO STRICT sent FROM chat.send_message_idempotent(
        p_message_id, p_chat_id, p_sender_user_id, p_to_user_ids, p_content, 'attachment',
        p_reply_to_message_id, p_thread_root_id, COALESCE(p_is_thread_root, false), COALESCE(p_is_whisper, false), p_via_app,
        p_item_id, p_item_version, p_forwarded_from, p_file_blob_id, COALESCE(p_is_sticker, false));
    PERFORM pg_catalog.set_config('chat.send_group_message', '', true);
    PERFORM pg_catalog.set_config('chat.send_group', '', true);
    PERFORM chat.message_annotations_bind(NULL, NULL);
    -- A replay is the same send only with the same comments.
    IF sent.annotations IS DISTINCT FROM v_annotations THEN
        RAISE EXCEPTION 'idempotency conflict for message %', p_message_id USING ERRCODE = '23505';
    END IF;
    RETURN NEXT sent;
END;
$function$;
REVOKE ALL ON FUNCTION chat.attachment_message(text,text,text,text[],text,text,text,boolean,boolean,text,uuid,integer,text,uuid,boolean,jsonb,jsonb) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION chat.attachment_message(text,text,text,text[],text,text,text,boolean,boolean,text,uuid,integer,text,uuid,boolean,jsonb,jsonb) TO authenticated;

NOTIFY pgrst, 'reload schema';
