-- Roll back 20261220070000_copy_and_document_through_place: a copy in a chat's own folder (chat.workspace_copy_as) and a new text document
-- (chat.workspace_create_document_as) again make their own row with their own checks, and chat.folder_file_put again
-- refuses a text over the limit as attachment_snapshot_text_needed. Each function is restored as it was, with its
-- grants. Run on that schema only.
BEGIN;
SET LOCAL lock_timeout = '5s';
SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('gugu:foundation-install:v1', 0));
DO $order$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM gugu_install.releases WHERE version = '20261220070000_copy_and_document_through_place')
       OR EXISTS (SELECT 1 FROM gugu_install.releases WHERE version <> 'foundation-v1' AND version > '20261220070000_copy_and_document_through_place') THEN
        RAISE EXCEPTION '20261220070000_copy_and_document_through_place rollback requires its release and no later release';
    END IF;
END $order$;

CREATE OR REPLACE FUNCTION chat.folder_file_put(p_chat_id text, p_as_user_id text, p_folder text, p_file_name text, p_blob_id uuid, p_declared_type text, p_text text, p_source_message_ids text[], p_read_only boolean)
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

CREATE OR REPLACE FUNCTION chat.workspace_copy_as(p_item_id text, p_as_user_id text, p_name text DEFAULT NULL::text, p_folder text DEFAULT NULL::text)
 RETURNS TABLE(id uuid, chat_id text, kind text, filename text, content_type text, size_bytes bigint, pointer text, source_message_ids text[], created_by text, version integer, created_at timestamp with time zone, updated_at timestamp with time zone, parent_id uuid, system_role text, path text, read_only boolean)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
    v_actor TEXT := chat.workspace_actor_for(p_as_user_id);
    v_item chat.workspace_items%ROWTYPE;
    v_parent UUID;
    v_name TEXT;
    v_id UUID;
BEGIN
    -- #359: quota admission before any file row lock.
    PERFORM pg_catalog.pg_advisory_xact_lock(
        pg_catalog.hashtextextended('gugu:file-transfer:quota',0));
    v_item := chat.workspace_item_for(p_item_id, v_actor, false);
    IF v_item.kind = 'folder' THEN
        RAISE EXCEPTION USING HINT = 'file_place_invalid', MESSAGE = format('%s is a folder', v_item.filename);
    END IF;
    IF v_item.host_device_id IS NOT NULL THEN
        RAISE EXCEPTION USING HINT = 'file_upload_needed', DETAIL = v_item.id::text,
            MESSAGE = format('%s is kept on the device that sent it: that device uploads it once, then it is copied', v_item.filename);
    END IF;
    IF v_item.blob_id IS NOT NULL THEN PERFORM chat.file_blob_take(v_item.blob_id); END IF;
    v_parent := CASE WHEN p_folder IS NULL THEN v_item.parent_id ELSE chat.workspace_folder_for(v_item.chat_id, p_folder, v_actor, true) END;
    -- A copy in the system attachments folder would look like something sent: it goes to the top of the folder.
    IF v_parent IS NOT NULL AND EXISTS (SELECT 1 FROM chat.workspace_items f WHERE f.id = v_parent AND f.system_role IS NOT NULL) THEN
        v_parent := NULL;
    END IF;
    v_name := COALESCE(NULLIF(btrim(COALESCE(p_name, '')), ''),
        CASE WHEN v_item.filename ~ '\.[^./]+$'
             THEN regexp_replace(v_item.filename, '(\.[^./]+)$', ' 副本\1')
             ELSE v_item.filename || ' 副本' END);
    INSERT INTO chat.workspace_items AS w (chat_id, parent_id, kind, filename, content_type, size_bytes, blob_id, inline_text,
        source_message_ids, created_by, read_only)
    VALUES (v_item.chat_id, v_parent, v_item.kind, v_name, v_item.content_type, v_item.size_bytes, v_item.blob_id,
            CASE WHEN v_item.kind = 'document' THEN COALESCE(v_item.inline_text, '') END, '{}', v_actor, false)
    RETURNING w.id INTO v_id;
    RETURN QUERY
    SELECT w.id, w.chat_id, w.kind, w.filename, w.content_type, w.size_bytes, chat.file_blob_pointer(w.blob_id),
           w.source_message_ids, w.created_by, w.version, w.created_at, w.updated_at,
           w.parent_id, w.system_role, chat.workspace_path_of(w.id), w.read_only
      FROM chat.workspace_items w
     WHERE w.id = v_id;
END;
$function$;
REVOKE ALL ON FUNCTION chat.workspace_copy_as(text,text,text,text) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION chat.workspace_copy_as(text,text,text,text) TO authenticated;

CREATE OR REPLACE FUNCTION chat.workspace_create_document_as(p_chat_id text, p_as_user_id text, p_title text, p_content text DEFAULT ''::text, p_content_type text DEFAULT NULL::text, p_source_message_ids text[] DEFAULT NULL::text[], p_folder text DEFAULT NULL::text, p_read_only boolean DEFAULT false)
 RETURNS TABLE(id uuid, chat_id text, kind text, filename text, content_type text, size_bytes bigint, pointer text, source_message_ids text[], created_by text, version integer, created_at timestamp with time zone, updated_at timestamp with time zone, parent_id uuid, system_role text, path text)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
    v_actor TEXT := chat.workspace_actor_for(p_as_user_id);
    v_title TEXT := btrim(COALESCE(p_title, ''));
    v_content TEXT := COALESCE(p_content, '');
    v_parent UUID;
    v_id UUID;
BEGIN
    p_chat_id := chat.workspace_require_room_member(p_chat_id, v_actor);
    IF v_title = '' THEN RAISE EXCEPTION 'workspace_create_document: title is required'; END IF;
    IF octet_length(v_content) > chat.workspace_text_max_bytes() THEN
        RAISE EXCEPTION USING HINT = 'file_too_large',
            MESSAGE = format('workspace_create_document: a live text file holds at most %s bytes; this one is %s',
                             chat.workspace_text_max_bytes(), octet_length(v_content));
    END IF;
    v_parent := chat.workspace_folder_for(p_chat_id, p_folder, v_actor, true);
    INSERT INTO chat.workspace_items AS w (chat_id, parent_id, kind, filename, content_type, inline_text, size_bytes, source_message_ids, created_by, read_only)
    VALUES (p_chat_id, v_parent, 'document', v_title, NULL,
            v_content, octet_length(v_content), COALESCE(p_source_message_ids, '{}'), v_actor, COALESCE(p_read_only, false))
    RETURNING w.id INTO v_id;
    RETURN QUERY
    SELECT w.id, w.chat_id, w.kind, w.filename, w.content_type, w.size_bytes, chat.file_blob_pointer(w.blob_id),
           w.source_message_ids, w.created_by, w.version, w.created_at, w.updated_at,
           w.parent_id, w.system_role, chat.workspace_path_of(w.id)
      FROM chat.workspace_items w
     WHERE w.id = v_id;
END;
$function$;
REVOKE ALL ON FUNCTION chat.workspace_create_document_as(text,text,text,text,text,text[],text,boolean) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION chat.workspace_create_document_as(text,text,text,text,text,text[],text,boolean) TO authenticated;

DELETE FROM gugu_install.releases WHERE version = '20261220070000_copy_and_document_through_place';
NOTIFY pgrst, 'reload schema';
COMMIT;
