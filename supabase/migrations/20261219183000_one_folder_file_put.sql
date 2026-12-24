-- An upload, a share and a forward put their file into a chat's folder by one function, chat.folder_file_put: an upload
-- through chat.upload_place (for chat.file_place_as and chat.attachment_place), a copy of a file already stored, shared
-- or forwarded into another chat, through chat.attachment_place_share and chat.attachment_place_forward.
--
-- Not yet through it: chat.workspace_copy_as (an App's files.copy, a copy of a stored file in the same chat) and
-- chat.workspace_create_document_as (a new text document) still make their own row; both come into it next, with the
-- device files. file_private.publish_revision (a device's project file) stays apart: its row holds neither stored bytes
-- nor text, only what the device keeps, so it is no folder_file_put row.
--
-- Before, a copy was put by two more implementations of the same placement: chat.attachment_item_typed (bytes) and
-- chat.attachment_document_for (a text document), each with its own checks and its own type rule. Now:
--   - chat.folder_file_put decides once who may write (signed in, acting as themselves or their own agent, a member of
--     the chat or of a topic's group, friends in a DM between two people), the name (required; the folder's own rules
--     make it unique and fit), the folder, read-only, a document's text (at most chat.workspace_text_max_bytes()), and
--     the file's type;
--   - one type rule, chat.file_type_for(stored type, declared type, name); chat.file_upload_type is that rule for an
--     upload. Where the copy's rule differed (a declared image type over bytes that are no image), a copy now takes its
--     name's type before its bytes' type, as an upload does;
--   - chat.attachment_copy_put is the copy a message makes in the 附件 folder: a retry of the same message answers the
--     copy it made, a text document included. Before, a retried share of a text document made a second copy, and the
--     message then failed as a conflict with its first send.
-- What a share or a forward decides about its source (readable, expired, kept on a device, the same chat, read-only)
-- is unchanged.
--
-- Dropped: chat.attachment_item_typed, chat.attachment_document_for.
-- Rollback: ops/rollback-one-folder-file-put.sql.
SET LOCAL lock_timeout = '5s';

-- @@@file-type-rule - the one rule for a file's type: an image is what its bytes say; otherwise what its writer
-- declared, unless that is generic; then what its name says; then what its bytes say.
CREATE FUNCTION chat.file_type_for(p_stored_type text, p_declared_type text, p_file_name text)
 RETURNS text
 LANGUAGE sql
 IMMUTABLE
 SET search_path TO ''
AS $function$
    SELECT CASE
        WHEN lower(btrim(p_stored_type)) LIKE 'image/%' THEN p_stored_type
        WHEN NOT chat.file_type_generic(own.t) AND lower(btrim(own.t)) NOT LIKE 'image/%' THEN own.t
        WHEN named.t IS NOT NULL AND lower(btrim(named.t)) NOT LIKE 'image/%' THEN named.t
        ELSE p_stored_type END
      FROM (SELECT COALESCE(p_declared_type, p_stored_type) AS t) own
     CROSS JOIN LATERAL (SELECT chat.file_type_from_name(p_file_name) AS t) named
$function$;
REVOKE ALL ON FUNCTION chat.file_type_for(text,text,text) FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION chat.file_upload_type(p_upload chat.file_blob_uploads, p_file_name text)
 RETURNS text
 LANGUAGE sql
 STABLE
 SET search_path TO ''
AS $function$
    SELECT chat.file_type_for(b.content_type, p_upload.content_type, p_file_name)
      FROM chat.file_blobs b
     WHERE b.id = p_upload.blob_id
$function$;
REVOKE ALL ON FUNCTION chat.file_upload_type(chat.file_blob_uploads,text) FROM PUBLIC, anon, authenticated, service_role;

-- @@@folder-file-put - the one INSERT of an uploaded, shared or forwarded folder file: bytes already stored (p_blob_id)
-- or a document's text (p_text).
CREATE FUNCTION chat.folder_file_put(p_chat_id text, p_as_user_id text, p_folder text, p_file_name text,
    p_blob_id uuid, p_declared_type text, p_text text, p_source_message_ids text[], p_read_only boolean)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
    v_actor TEXT := chat.workspace_actor_for(p_as_user_id);
    v_filename TEXT := btrim(COALESCE(p_file_name, ''));
    v_resource TEXT;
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
    IF (p_blob_id IS NULL) = (p_text IS NULL) THEN
        RAISE EXCEPTION 'folder_file_put: a file holds stored bytes or a document''s text, one of the two';
    END IF;
    IF p_text IS NOT NULL AND octet_length(p_text) > chat.workspace_text_max_bytes() THEN
        RAISE EXCEPTION USING HINT = 'attachment_snapshot_text_needed',
            MESSAGE = 'copying a text document into another chat needs its current text';
    END IF;
    IF p_blob_id IS NOT NULL THEN
        PERFORM chat.file_blob_take(p_blob_id);
        SELECT * INTO v_blob FROM chat.file_blobs b WHERE b.id = p_blob_id;
    END IF;
    v_parent := chat.workspace_folder_for(v_resource, p_folder, v_actor, true);
    INSERT INTO chat.workspace_items AS w (chat_id, parent_id, kind, filename, content_type, inline_text, size_bytes, blob_id,
        source_message_ids, created_by, read_only)
    VALUES (v_resource, v_parent, CASE WHEN p_text IS NULL THEN 'file' ELSE 'document' END, v_filename,
            CASE WHEN p_text IS NULL THEN chat.file_type_for(v_blob.content_type, p_declared_type, v_filename) ELSE p_declared_type END,
            p_text, COALESCE(v_blob.size_bytes, octet_length(p_text)), v_blob.id,
            COALESCE(p_source_message_ids, '{}'), v_actor, COALESCE(p_read_only, false))
    RETURNING w.id INTO v_id;
    RETURN v_id;
END;
$function$;
REVOKE ALL ON FUNCTION chat.folder_file_put(text,text,text,text,uuid,text,text,text[],boolean) FROM PUBLIC, anon, authenticated, service_role;

-- A message's copy of a stored file, in the 附件 folder: a retry of the same message answers the copy it made.
CREATE FUNCTION chat.attachment_copy_put(p_chat_id text, p_sender_user_id text, p_message_id text, p_file_name text,
    p_blob_id uuid, p_declared_type text, p_text text, p_read_only boolean)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
    v_resource TEXT := chat.workspace_require_room_member(p_chat_id, p_sender_user_id);
    v_folder UUID := chat.workspace_system_folder(v_resource, 'attachments');
    v_id UUID;
BEGIN
    SELECT w.id INTO v_id FROM chat.workspace_items w
     WHERE w.chat_id = v_resource AND w.parent_id = v_folder AND p_message_id = ANY (w.source_message_ids)
     LIMIT 1;
    IF FOUND THEN RETURN v_id; END IF;
    RETURN chat.folder_file_put(p_chat_id, p_sender_user_id, '附件', p_file_name, p_blob_id, p_declared_type, p_text,
        ARRAY[p_message_id], p_read_only);
END;
$function$;
REVOKE ALL ON FUNCTION chat.attachment_copy_put(text,text,text,text,uuid,text,text,boolean) FROM PUBLIC, anon, authenticated, service_role;

-- An upload: the same INSERT.
CREATE OR REPLACE FUNCTION chat.upload_place(p_staging_key text, p_chat_id text, p_as_user_id text, p_file_name text, p_folder text,
    p_source_message_ids text[], p_read_only boolean, p_is_whisper boolean)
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
    v_id := chat.folder_file_put(p_chat_id, v_actor, p_folder, v_filename, v_upload.blob_id, v_upload.content_type, NULL,
        p_source_message_ids, p_read_only);
    UPDATE chat.file_blob_uploads u SET item_id = v_id, item_version = 1 WHERE u.staging_key = p_staging_key;
    PERFORM chat.workspace_ingest_upload(p_staging_key);
    RETURN QUERY SELECT v_id, NULL::UUID;
END;
$function$;
REVOKE ALL ON FUNCTION chat.upload_place(text,text,text,text,text,text[],boolean,boolean) FROM PUBLIC, anon, authenticated, service_role;

-- A share: what it decides about its source is unchanged; its copy is chat.attachment_copy_put.
CREATE OR REPLACE FUNCTION chat.attachment_place_share(p_item_id uuid, p_chat_id text, p_sender_user_id text, p_message_id text, p_text text DEFAULT NULL::text, p_read_only boolean DEFAULT false)
 RETURNS TABLE(item_id uuid, item_version integer, envelope text, file_blob_id uuid)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
    v_item chat.workspace_items%ROWTYPE;
    v_resource TEXT;
    v_placed UUID;
    v_read_only BOOLEAN;
BEGIN
    -- #359: quota admission before any file row lock.
    PERFORM pg_catalog.pg_advisory_xact_lock(
        pg_catalog.hashtextextended('gugu:file-transfer:quota',0));
    PERFORM chat.attachment_sender_check(p_chat_id, p_sender_user_id);
    PERFORM chat.lock_lines(ARRAY[p_chat_id]); -- @@@line-first: the line before the chats row (gugu-dev#2284)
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
    IF v_item.kind = 'document' AND p_text IS NULL THEN
        RAISE EXCEPTION USING HINT = 'attachment_snapshot_text_needed', DETAIL = v_item.id::text,
            MESSAGE = format('%s is a text document: its copy needs its current text', v_item.filename);
    END IF;
    v_placed := chat.attachment_copy_put(p_chat_id, p_sender_user_id, p_message_id, v_item.filename,
        CASE WHEN v_item.kind = 'document' THEN NULL ELSE v_item.blob_id END, v_item.content_type,
        CASE WHEN v_item.kind = 'document' THEN p_text END, v_read_only);
    RETURN QUERY SELECT v_placed, 1, chat.workspace_item_envelope(v_placed), NULL::UUID;
END;
$function$;
REVOKE ALL ON FUNCTION chat.attachment_place_share(uuid,text,text,text,text,boolean) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION chat.attachment_place_share(uuid,text,text,text,text,boolean) TO authenticated;

-- A forward: what it decides about its source is unchanged; its copy is chat.attachment_copy_put.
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
    v_placed UUID;
    v_source_item chat.workspace_items%ROWTYPE;
BEGIN
    -- #359: quota admission before any file row lock.
    PERFORM pg_catalog.pg_advisory_xact_lock(
        pg_catalog.hashtextextended('gugu:file-transfer:quota',0));
    PERFORM chat.attachment_sender_check(p_chat_id, p_sender_user_id);
    PERFORM chat.lock_lines(ARRAY[p_chat_id]); -- @@@line-first: the line before the chats row (gugu-dev#2284)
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
        -- An envelope without a readable name (an old message) is copied as 未命名, as before.
        v_name := chat.workspace_clean_name(chat.attachment_envelope_name(v_source.content, v_blob.size_bytes, v_blob.content_type));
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
        v_placed := chat.attachment_copy_put(p_chat_id, p_sender_user_id, p_message_id, v_name, NULL, v_source_item.content_type,
            p_text, v_source_item.read_only);
        RETURN QUERY SELECT v_placed, 1, chat.workspace_item_envelope(v_placed), NULL::UUID;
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
    v_placed := chat.attachment_copy_put(p_chat_id, p_sender_user_id, p_message_id, v_name, v_blob_id,
        CASE WHEN v_source_item.blob_id = v_blob_id THEN v_source_item.content_type END, NULL, COALESCE(v_source_item.read_only, false));
    RETURN QUERY SELECT v_placed, 1, chat.workspace_item_envelope(v_placed), NULL::UUID;
END;
$function$;
REVOKE ALL ON FUNCTION chat.attachment_place_forward(text,text,text,text,boolean,text) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION chat.attachment_place_forward(text,text,text,text,boolean,text) TO authenticated;

DROP FUNCTION chat.attachment_item_typed(text,uuid,text,text,text,boolean,text);
DROP FUNCTION chat.attachment_document_for(text,text,text,text,text,text,boolean);

NOTIFY pgrst, 'reload schema';
