-- A copy made in a chat's own folder (chat.workspace_copy_as, an App's files.copy) and a new text document
-- (chat.workspace_create_document_as) now make their file by chat.folder_file_put, as an upload, a share and a forward
-- do (20261219180000, 20261219183000). Before, each had its own INSERT and its own checks.
--
-- What each decides for itself is unchanged: the copy's source (readable, not a folder, not kept on a device), its folder
-- (the source's own, or the one named; never a system folder) and its name (「<name> 副本.<ext>」 unless one is given);
-- the new document's title and folder. chat.folder_file_put decides who may write, the name, the folder, read-only, the
-- type and the text's size. So:
--   - in a DM between two people no longer friends, neither a copy nor a new document is made (dm_friendship_required),
--     as an upload is not;
--   - an empty title is refused as an empty name is (file_place_invalid, 'file name is required');
--   - a text over chat.workspace_text_max_bytes() is refused as file_transfer_too_large with that limit in DETAIL
--     (as every refusal for size, 20261219184000) wherever it comes from; a new document was told file_too_large, and
--     a share or forward that gave such a text attachment_snapshot_text_needed (no DETAIL), which asks for the text it
--     had given. A share or forward of a document that gives no text still gets attachment_snapshot_text_needed with
--     the document in DETAIL: the attachments function reads the text and sends again on exactly that;
--   - a copy of a file whose content is gone (no bytes, not on a device) is refused (attachment_source_gone), as a share
--     of it is; before, it made a file with nothing in it.
--
-- With this, chat.folder_file_put is the one INSERT of a folder file that holds stored bytes or text. Still apart:
-- file_private.publish_revision, a device's project file, whose row holds neither (only what the device keeps).
-- Rollback: ops/rollback-copy-and-document-through-place.sql.
SET LOCAL lock_timeout = '5s';

-- @@@folder-file-put - the one INSERT of a folder file that holds stored bytes (p_blob_id) or a document's text (p_text).
CREATE OR REPLACE FUNCTION chat.folder_file_put(p_chat_id text, p_as_user_id text, p_folder text, p_file_name text,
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
        RAISE EXCEPTION USING HINT = 'file_transfer_too_large', DETAIL = chat.workspace_text_max_bytes()::text,
            MESSAGE = format('a live text file holds at most %s bytes; this one is %s',
                             chat.workspace_text_max_bytes(), octet_length(p_text));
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
    IF v_item.kind = 'file' AND v_item.blob_id IS NULL THEN
        RAISE EXCEPTION USING HINT = 'attachment_source_gone', MESSAGE = format('%s has no content left', v_item.filename);
    END IF;
    v_parent := CASE WHEN p_folder IS NULL THEN v_item.parent_id ELSE chat.workspace_folder_for(v_item.chat_id, p_folder, v_actor, true) END;
    -- A copy in the system attachments folder would look like something sent: it goes to the top of the folder.
    IF v_parent IS NOT NULL AND EXISTS (SELECT 1 FROM chat.workspace_items f WHERE f.id = v_parent AND f.system_role IS NOT NULL) THEN
        v_parent := NULL;
    END IF;
    v_name := COALESCE(NULLIF(btrim(COALESCE(p_name, '')), ''),
        CASE WHEN v_item.filename ~ '\.[^./]+$'
             THEN regexp_replace(v_item.filename, '(\.[^./]+)$', ' 副本\1')
             ELSE v_item.filename || ' 副本' END);
    v_id := chat.folder_file_put(v_item.chat_id, v_actor, v_parent::text, v_name,
        CASE WHEN v_item.kind = 'document' THEN NULL ELSE v_item.blob_id END, v_item.content_type,
        CASE WHEN v_item.kind = 'document' THEN COALESCE(v_item.inline_text, '') END, '{}', false);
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
    v_id UUID;
BEGIN
    -- A document's type is its name's (chat.workspace_document_type_from_name): p_content_type is not read.
    v_id := chat.folder_file_put(p_chat_id, p_as_user_id, p_folder, p_title, NULL, NULL, COALESCE(p_content, ''),
        p_source_message_ids, p_read_only);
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

NOTIFY pgrst, 'reload schema';
