-- Roll back 20261219183000_one_folder_file_put: a copy shared or forwarded into a chat is again put by chat.attachment_item_typed (bytes) and
-- chat.attachment_document_for (a text document), apart from chat.upload_place, each with its own type rule; a retried
-- share of a text document again makes a second copy. Each function is restored as it was, with its grants. Run on that
-- schema only.
BEGIN;
SET LOCAL lock_timeout = '5s';
SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('gugu:foundation-install:v1', 0));
DO $order$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM gugu_install.releases WHERE version = '20261219183000_one_folder_file_put')
       OR EXISTS (SELECT 1 FROM gugu_install.releases WHERE version <> 'foundation-v1' AND version > '20261219183000_one_folder_file_put') THEN
        RAISE EXCEPTION '20261219183000_one_folder_file_put rollback requires its release and no later release';
    END IF;
END $order$;

CREATE FUNCTION chat.attachment_item_typed(p_chat_id text, p_blob_id uuid, p_file_name text, p_sender_user_id text, p_message_id text, p_read_only boolean, p_content_type text)
 RETURNS chat.workspace_items
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
    v_blob chat.file_blobs%ROWTYPE;
    v_folder UUID;
    v_stored TEXT := chat.workspace_stored_name(p_file_name);
    v_item chat.workspace_items%ROWTYPE;
BEGIN
    -- #359: quota admission before any file row lock.
    PERFORM pg_catalog.pg_advisory_xact_lock(
        pg_catalog.hashtextextended('gugu:file-transfer:quota',0));
    p_chat_id := chat.workspace_require_room_member(p_chat_id, p_sender_user_id);
    PERFORM chat.file_blob_take(p_blob_id);
    SELECT * INTO v_blob FROM chat.file_blobs b WHERE b.id = p_blob_id;
    v_folder := chat.workspace_system_folder(p_chat_id, 'attachments');
    SELECT * INTO v_item FROM chat.workspace_items w
     WHERE w.chat_id = p_chat_id AND w.parent_id = v_folder AND p_message_id = ANY (w.source_message_ids)
     LIMIT 1;
    IF FOUND THEN RETURN v_item; END IF;
    INSERT INTO chat.workspace_items AS w (chat_id, parent_id, kind, filename, content_type, size_bytes, blob_id, source_message_ids, created_by, read_only)
    VALUES (p_chat_id, v_folder, 'file', v_stored, CASE WHEN lower(btrim(v_blob.content_type)) LIKE 'image/%' OR chat.file_type_generic(p_content_type)
            OR lower(btrim(p_content_type)) LIKE 'image/%' THEN v_blob.content_type ELSE p_content_type END, v_blob.size_bytes, v_blob.id, ARRAY[p_message_id], p_sender_user_id,
            COALESCE(p_read_only, false))
    RETURNING * INTO v_item;
    RETURN v_item;
END;
$function$;
ALTER FUNCTION chat.attachment_item_typed(text,uuid,text,text,text,boolean,text) OWNER TO postgres;
REVOKE ALL ON FUNCTION chat.attachment_item_typed(text,uuid,text,text,text,boolean,text) FROM PUBLIC, anon, authenticated, service_role;

CREATE FUNCTION chat.attachment_document_for(p_chat_id text, p_file_name text, p_text text, p_content_type text, p_sender_user_id text, p_message_id text, p_read_only boolean)
 RETURNS chat.workspace_items
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE v_item chat.workspace_items%ROWTYPE;
BEGIN
    p_chat_id := chat.workspace_require_room_member(p_chat_id, p_sender_user_id);
    IF p_text IS NULL OR octet_length(p_text) > chat.workspace_text_max_bytes() THEN
        RAISE EXCEPTION USING HINT = 'attachment_snapshot_text_needed',
            MESSAGE = 'copying a text document into another chat needs its current text';
    END IF;
    INSERT INTO chat.workspace_items AS w (chat_id, parent_id, kind, filename, content_type, inline_text, size_bytes, source_message_ids, created_by, read_only)
    VALUES (p_chat_id, chat.workspace_system_folder(p_chat_id, 'attachments'), 'document', chat.workspace_stored_name(p_file_name),
            p_content_type, p_text, octet_length(p_text), ARRAY[p_message_id], p_sender_user_id, COALESCE(p_read_only, false))
    RETURNING * INTO v_item;
    RETURN v_item;
END $function$;
REVOKE ALL ON FUNCTION chat.attachment_document_for(text,text,text,text,text,text,boolean) FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION chat.attachment_place_share(p_item_id uuid, p_chat_id text, p_sender_user_id text, p_message_id text, p_text text DEFAULT NULL::text, p_read_only boolean DEFAULT false)
 RETURNS TABLE(item_id uuid, item_version integer, envelope text, file_blob_id uuid)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
    v_item chat.workspace_items%ROWTYPE;
    v_resource TEXT;
    v_placed chat.workspace_items%ROWTYPE;
    v_read_only BOOLEAN;
BEGIN
    -- #359: quota admission before any file row lock.
    PERFORM pg_catalog.pg_advisory_xact_lock(
        pg_catalog.hashtextextended('gugu:file-transfer:quota',0));
    PERFORM chat.attachment_sender_check(p_chat_id, p_sender_user_id);
    PERFORM chat.lock_lines(ARRAY[p_chat_id]); -- @@@line-first: the line before the chats row
    PERFORM 1 FROM chat.chats c WHERE c.id = p_chat_id FOR NO KEY UPDATE;
    IF NULLIF(p_message_id, '') IS NULL THEN
        RAISE EXCEPTION 'attachment_share: a message id is required';
    END IF;
    v_item := chat.workspace_item_for(p_item_id::TEXT, p_sender_user_id, false);
    IF v_item.kind = 'folder' THEN
        RAISE EXCEPTION USING HINT = 'file_place_invalid',
            MESSAGE = format('%s is a folder: send its link instead', v_item.filename);
    END IF;
    IF v_item.blob_id IS NOT NULL AND chat.file_transfer_reference_expired(v_item.blob_id,v_item.chat_id) THEN
        RAISE EXCEPTION 'File has expired; upload a new copy' USING HINT='file_transfer_expired';
    END IF;
    IF v_item.kind = 'file' AND v_item.blob_id IS NULL AND v_item.host_device_id IS NULL THEN
        RAISE EXCEPTION USING HINT = 'attachment_source_gone', MESSAGE = format('%s has no content left', v_item.filename);
    END IF;
    v_read_only := v_item.read_only OR COALESCE(p_read_only, false);
    v_resource := chat.workspace_require_room_member(p_chat_id, p_sender_user_id);
    IF v_item.chat_id = v_resource AND v_read_only = v_item.read_only THEN
        RETURN QUERY SELECT v_item.id, 1, chat.workspace_item_envelope(v_item.id), NULL::UUID;
        RETURN;
    END IF;
    IF v_item.host_device_id IS NOT NULL THEN
        RAISE EXCEPTION USING HINT = 'file_upload_needed', DETAIL = v_item.id::text,
            MESSAGE = format('%s is kept on the device that sent it: that device uploads it once, then it is sent', v_item.filename);
    END IF;
    IF v_item.kind = 'document' THEN
        IF p_text IS NULL THEN
            RAISE EXCEPTION USING HINT = 'attachment_snapshot_text_needed', DETAIL = v_item.id::text,
                MESSAGE = format('%s is a text document: its copy needs its current text', v_item.filename);
        END IF;
        v_placed := chat.attachment_document_for(p_chat_id, v_item.filename, p_text, v_item.content_type, p_sender_user_id, p_message_id, v_read_only);
    ELSE
        v_placed := chat.attachment_item_typed(p_chat_id, v_item.blob_id, v_item.filename, p_sender_user_id, p_message_id, v_read_only, v_item.content_type);
    END IF;
    RETURN QUERY SELECT v_placed.id, 1, chat.workspace_item_envelope(v_placed.id), NULL::UUID;
END;
$function$;
REVOKE ALL ON FUNCTION chat.attachment_place_share(uuid,text,text,text,text,boolean) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION chat.attachment_place_share(uuid,text,text,text,text,boolean) TO authenticated;

CREATE OR REPLACE FUNCTION chat.attachment_place_forward(p_source_message_id text, p_chat_id text, p_sender_user_id text, p_message_id text, p_is_whisper boolean DEFAULT false, p_text text DEFAULT NULL::text)
 RETURNS TABLE(item_id uuid, item_version integer, envelope text, file_blob_id uuid)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
    v_source chat.messages%ROWTYPE;
    v_blob chat.file_blobs%ROWTYPE;
    v_blob_id UUID;
    v_name TEXT;
    v_item chat.workspace_items%ROWTYPE;
    v_source_item chat.workspace_items%ROWTYPE;
BEGIN
    -- #359: quota admission before any file row lock.
    PERFORM pg_catalog.pg_advisory_xact_lock(
        pg_catalog.hashtextextended('gugu:file-transfer:quota',0));
    PERFORM chat.attachment_sender_check(p_chat_id, p_sender_user_id);
    PERFORM chat.lock_lines(ARRAY[p_chat_id]); -- @@@line-first: the line before the chats row
    PERFORM 1 FROM chat.chats c WHERE c.id = p_chat_id FOR NO KEY UPDATE;
    SELECT * INTO v_source FROM chat.messages m WHERE m.id = p_source_message_id AND m.deleted_at IS NULL;
    IF NOT FOUND OR NOT chat.can_read_message(p_source_message_id, p_sender_user_id) THEN
        RAISE EXCEPTION USING HINT = 'attachment_source_not_found',
            MESSAGE = format('message %s is not one you can read', p_source_message_id);
    END IF;
    IF v_source.retracted_at IS NOT NULL THEN
        RAISE EXCEPTION USING HINT = 'attachment_source_retracted', MESSAGE = format('message %s was retracted', p_source_message_id);
    END IF;
    IF v_source.file_blob_id IS NOT NULL THEN
        v_blob_id := v_source.file_blob_id;
        SELECT * INTO v_blob FROM chat.file_blobs b WHERE b.id = v_blob_id;
        v_name := chat.attachment_envelope_name(v_source.content, v_blob.size_bytes, v_blob.content_type);
    ELSIF v_source.file_item_id IS NOT NULL THEN
        SELECT * INTO v_source_item FROM chat.workspace_items w WHERE w.id = v_source.file_item_id;
        v_blob_id := v_source_item.blob_id;
        SELECT * INTO v_blob FROM chat.file_blobs b WHERE b.id = v_blob_id;
        v_name := v_source_item.filename;
    ELSE
        RAISE EXCEPTION USING HINT = 'attachment_source_gone',
            MESSAGE = 'that message has no file to forward (it was deleted from its folder, or it is not an attachment)';
    END IF;
    IF v_source_item.host_device_id IS NOT NULL THEN
        RAISE EXCEPTION USING HINT = 'file_upload_needed', DETAIL = v_source_item.id::text,
            MESSAGE = format('%s is kept on the device that sent it: that device uploads it once, then it is sent', v_name);
    END IF;
    IF v_blob_id IS NOT NULL AND chat.file_transfer_reference_expired(v_blob_id,v_source.chat_id) THEN
        RAISE EXCEPTION 'File has expired; upload a new copy' USING HINT='file_transfer_expired';
    END IF;
    IF v_source_item.id IS NOT NULL
       AND v_source_item.chat_id = chat.workspace_require_room_member(p_chat_id, p_sender_user_id) AND NOT COALESCE(p_is_whisper, false) THEN
        RETURN QUERY SELECT v_source_item.id, 1, chat.workspace_item_envelope(v_source_item.id), NULL::UUID;
        RETURN;
    END IF;
    IF v_source_item.kind = 'document' THEN
        IF COALESCE(p_is_whisper, false) THEN
            RAISE EXCEPTION USING HINT = 'attachment_forward_needs_bytes',
                MESSAGE = format('%s is a text document: send it in the chat, not as a whisper', v_name);
        END IF;
        IF p_text IS NULL THEN
            RAISE EXCEPTION USING HINT = 'attachment_snapshot_text_needed', DETAIL = v_source_item.id::text,
                MESSAGE = format('%s is a text document: its copy needs its current text', v_name);
        END IF;
        v_item := chat.attachment_document_for(p_chat_id, v_name, p_text, v_source_item.content_type, p_sender_user_id, p_message_id, v_source_item.read_only);
        RETURN QUERY SELECT v_item.id, 1, chat.workspace_item_envelope(v_item.id), NULL::UUID;
        RETURN;
    END IF;
    IF v_blob_id IS NULL THEN
        RAISE EXCEPTION USING HINT = 'attachment_source_gone', MESSAGE = 'that file has no bytes left';
    END IF;
    IF COALESCE(p_is_whisper, false) THEN
        PERFORM chat.file_blob_take(v_blob_id);
        RETURN QUERY SELECT NULL::UUID, NULL::INTEGER, chat.attachment_envelope(v_name, v_blob.size_bytes, v_blob.content_type), v_blob_id;
        RETURN;
    END IF;
    v_item := chat.attachment_item_typed(p_chat_id, v_blob_id, v_name, p_sender_user_id, p_message_id, COALESCE(v_source_item.read_only, false), CASE WHEN v_source_item.blob_id = v_blob_id THEN v_source_item.content_type END);
    RETURN QUERY SELECT v_item.id, 1, chat.workspace_item_envelope(v_item.id), NULL::UUID;
END;
$function$;
REVOKE ALL ON FUNCTION chat.attachment_place_forward(text,text,text,text,boolean,text) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION chat.attachment_place_forward(text,text,text,text,boolean,text) TO authenticated;

CREATE OR REPLACE FUNCTION chat.upload_place(p_staging_key text, p_chat_id text, p_as_user_id text, p_file_name text, p_folder text, p_source_message_ids text[], p_read_only boolean, p_is_whisper boolean)
 RETURNS TABLE(item_id uuid, file_blob_id uuid)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
    v_actor TEXT := chat.workspace_actor_for(p_as_user_id);
    v_filename TEXT := btrim(COALESCE(p_file_name, ''));
    v_resource TEXT;
    v_upload chat.file_blob_uploads%ROWTYPE;
    v_blob chat.file_blobs%ROWTYPE;
    v_parent UUID;
    v_id UUID;
BEGIN
    -- #359: quota admission before any file row lock.
    PERFORM pg_catalog.pg_advisory_xact_lock(
        pg_catalog.hashtextextended('gugu:file-transfer:quota',0));
    v_resource := chat.workspace_require_room_member(p_chat_id, v_actor);
    PERFORM chat_private.require_dm_friendship(p_chat_id);
    IF v_filename = '' THEN
        RAISE EXCEPTION USING HINT = 'file_place_invalid', MESSAGE = 'file name is required: a file put in a folder needs a name';
    END IF;
    IF COALESCE(p_is_whisper, false) AND COALESCE(p_read_only, false) THEN
        RAISE EXCEPTION USING HINT = 'file_place_invalid',
            MESSAGE = 'a whisper''s file is not a folder file: it cannot be read-only';
    END IF;
    -- Someone else's, expired, or already sent as a message: refused here.
    v_upload := chat.file_upload_take(p_staging_key);
    IF v_upload.item_id IS NOT NULL THEN
        -- Placed already: a retry answers the same file, in this chat's folder only.
        IF COALESCE(p_is_whisper, false)
           OR NOT EXISTS (SELECT 1 FROM chat.workspace_items w WHERE w.id = v_upload.item_id AND w.chat_id = v_resource) THEN
            RAISE EXCEPTION USING HINT = 'attachment_upload_used',
                MESSAGE = format('upload %s was already placed elsewhere', p_staging_key);
        END IF;
        RETURN QUERY SELECT v_upload.item_id, NULL::UUID;
        RETURN;
    END IF;
    IF COALESCE(p_is_whisper, false) THEN
        RETURN QUERY SELECT NULL::UUID, v_upload.blob_id;
        RETURN;
    END IF;
    SELECT * INTO v_blob FROM chat.file_blobs b WHERE b.id = v_upload.blob_id;
    v_parent := chat.workspace_folder_for(v_resource, p_folder, v_actor, true);
    INSERT INTO chat.workspace_items AS w (chat_id, parent_id, kind, filename, content_type, size_bytes, blob_id, source_message_ids, created_by, read_only)
    VALUES (v_resource, v_parent, 'file', v_filename, chat.file_upload_type(v_upload, v_filename), v_blob.size_bytes, v_blob.id,
            COALESCE(p_source_message_ids, '{}'), v_actor, COALESCE(p_read_only, false))
    RETURNING w.id INTO v_id;
    UPDATE chat.file_blob_uploads u SET item_id = v_id, item_version = 1 WHERE u.staging_key = p_staging_key;
    PERFORM chat.workspace_ingest_upload(p_staging_key);
    RETURN QUERY SELECT v_id, NULL::UUID;
END;
$function$;
REVOKE ALL ON FUNCTION chat.upload_place(text,text,text,text,text,text[],boolean,boolean) FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION chat.file_upload_type(p_upload chat.file_blob_uploads, p_file_name text)
 RETURNS text
 LANGUAGE sql
 STABLE
 SET search_path TO ''
AS $function$
    SELECT CASE
        WHEN lower(btrim(b.content_type)) LIKE 'image/%' THEN b.content_type
        WHEN NOT chat.file_type_generic(own.t) AND lower(btrim(own.t)) NOT LIKE 'image/%' THEN own.t
        WHEN named.t IS NOT NULL AND lower(btrim(named.t)) NOT LIKE 'image/%' THEN named.t
        ELSE b.content_type END
      FROM chat.file_blobs b
     CROSS JOIN LATERAL (SELECT COALESCE(p_upload.content_type, b.content_type) AS t) own
     CROSS JOIN LATERAL (SELECT chat.file_type_from_name(p_file_name) AS t) named
     WHERE b.id = p_upload.blob_id
$function$;
REVOKE ALL ON FUNCTION chat.file_upload_type(chat.file_blob_uploads,text) FROM PUBLIC, anon, authenticated, service_role;

DROP FUNCTION chat.attachment_copy_put(text,text,text,text,uuid,text,text,boolean);
DROP FUNCTION chat.folder_file_put(text,text,text,text,uuid,text,text,text[],boolean);
DROP FUNCTION chat.file_type_for(text,text,text);

DELETE FROM gugu_install.releases WHERE version = '20261219183000_one_folder_file_put';
NOTIFY pgrst, 'reload schema';
COMMIT;
