-- An upload is put into a chat's folder by one function, chat.upload_place, whichever way it comes in: placed alone
-- (chat.file_place_as: an App or an agent writing a file) or sent with a message (chat.attachment_commit, and an agent
-- sending as its owner, chat.send_friend_file_as_owner, both through chat.attachment_place). New content for a folder
-- file is chat.file_replace_as, also both ways.
--
-- Before, the two ways were two implementations of the same placement (chat.attachment_place with
-- chat.attachment_item_typed, and chat.file_place_as), and a fix to one had to be made again in the other
-- (20261214037500 typed a file by its upload in both). They had drifted apart:
--   - placed alone, a DM between two people no longer friends could still be written to; a send could not;
--   - an upload placed alone could then be committed as a message, which made a second file of the same bytes
--     (「name (2)」) and pointed the upload at it;
--   - new content that is the content the file already has was refused placed alone, accepted with a message.
-- One function now decides each of these once:
--   - who may write (signed in, acting as themselves or their own agent, a member of the chat or of a topic's group,
--     friends in a DM between two people), the name (required; the folder's own rules make it unique), the file's
--     type (chat.file_upload_type), read-only (fixed when it is made), the folder (a path, a folder id, 附件, or the
--     top when none is named), a text file becoming a live document (chat.workspace_ingest_upload);
--   - an upload is used once: placed, it answers the same file again (a retry); it cannot then be sent as a message;
--     sent, it cannot then be placed;
--   - a whisper's file is not a folder file: its upload is taken as it is and no item is made.
-- What a message adds stays in chat.attachment_place, which now only checks the sender and the message's own
-- rules, takes the chat's line and row before the folder (the message locks them next), calls the one placement or
-- chat.file_replace_as, and records the message on the upload. chat.attachment_place_version is folded into it.
-- New content identical to the file's own is a write that changes nothing, accepted both ways.
--
-- Dropped: chat.attachment_place_version (folded into chat.attachment_place), chat.attachment_item_for (called by
-- nothing since 20261214037500). chat.attachment_item_typed stays for copies of files already stored (share, forward).
-- Rollback: ops/rollback-one-upload-place.sql.
SET LOCAL lock_timeout = '5s';

-- @@@one-upload-place - the only place an upload becomes a folder file (or a whisper's file).
CREATE FUNCTION chat.upload_place(p_staging_key text, p_chat_id text, p_as_user_id text, p_file_name text, p_folder text,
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

-- Placed alone: the one placement, answered as the file it made.
CREATE OR REPLACE FUNCTION chat.file_place_as(p_staging_key text, p_chat_id text, p_as_user_id text, p_file_name text, p_folder text DEFAULT NULL::text, p_source_message_ids text[] DEFAULT NULL::text[], p_read_only boolean DEFAULT false)
 RETURNS TABLE(id uuid, chat_id text, kind text, filename text, content_type text, size_bytes bigint, pointer text, source_message_ids text[], created_by text, version integer, created_at timestamp with time zone, updated_at timestamp with time zone, parent_id uuid, system_role text, path text, read_only boolean)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
    v_id UUID;
BEGIN
    SELECT p.item_id INTO v_id
      FROM chat.upload_place(p_staging_key, p_chat_id, p_as_user_id, p_file_name, p_folder, p_source_message_ids, COALESCE(p_read_only, false), false) p;
    RETURN QUERY
    SELECT w.id, w.chat_id, w.kind, w.filename, w.content_type, w.size_bytes, chat.file_blob_pointer(w.blob_id),
           w.source_message_ids, w.created_by, w.version, w.created_at, w.updated_at,
           w.parent_id, w.system_role, chat.workspace_path_of(w.id), w.read_only
      FROM chat.workspace_items w
     WHERE w.id = v_id;
END;
$function$;
REVOKE ALL ON FUNCTION chat.file_place_as(text,text,text,text,text,text[],boolean) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION chat.file_place_as(text,text,text,text,text,text[],boolean) TO authenticated;

-- New content: unchanged, except that the content the file already has (unchanged since it was read) is a write that
-- changes nothing, read-only or not, as a send of it already was (chat.attachment_place_version).
CREATE OR REPLACE FUNCTION chat.file_replace_as(p_staging_key text, p_item_id text, p_as_user_id text, p_expected_version integer DEFAULT NULL::integer, p_expected_updated_at timestamp with time zone DEFAULT NULL::timestamp with time zone)
 RETURNS TABLE(id uuid, chat_id text, kind text, filename text, content_type text, size_bytes bigint, pointer text, source_message_ids text[], created_by text, version integer, created_at timestamp with time zone, updated_at timestamp with time zone, pruned_pointers text[], parent_id uuid, system_role text, path text, updated_by text)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
    v_actor TEXT := chat.workspace_actor_for(p_as_user_id);
    v_item chat.workspace_items%ROWTYPE;
    v_upload chat.file_blob_uploads%ROWTYPE;
    v_blob chat.file_blobs%ROWTYPE;
BEGIN
    -- #359: quota admission before any file row lock.
    PERFORM pg_catalog.pg_advisory_xact_lock(
        pg_catalog.hashtextextended('gugu:file-transfer:quota',0));
    v_item := chat.workspace_item_for(p_item_id, v_actor, true);
    v_upload := chat.file_upload_take(p_staging_key);
    IF v_upload.item_id IS NOT NULL THEN
        -- 重试:上次已经把这个文件换成了这份字节(换到别的条目上的上传不能再用)。
        IF v_upload.item_id IS DISTINCT FROM v_item.id THEN
            RAISE EXCEPTION USING HINT = 'attachment_upload_used',
                MESSAGE = format('upload %s was already placed elsewhere', p_staging_key);
        END IF;
    ELSE
        -- A replacement says which content it replaces; one that names nothing would overwrite unseen content (gugu-dev#1865).
        IF p_expected_updated_at IS NULL AND p_expected_version IS NULL THEN
            RAISE EXCEPTION USING HINT = 'workspace_version_conflict', DETAIL = to_json(v_item.updated_at)#>>'{}',
                MESSAGE = 'Download the file again before replacing it (先重新下载再替换): this replacement names no updated_at';
        END IF;
        -- The content the file already has, unchanged since the writer read it: nothing to write (read-only or not).
        -- A file kept on a device has no blob: never the same content (IS NOT DISTINCT FROM: a NULL must not skip the write).
        IF NOT (v_item.kind = 'file' AND v_item.blob_id IS NOT NULL AND v_upload.blob_id IS NOT DISTINCT FROM v_item.blob_id
                AND (p_expected_updated_at IS NULL OR p_expected_updated_at IS NOT DISTINCT FROM v_item.updated_at)) THEN
            PERFORM chat.workspace_require_writable(v_item);
            IF v_item.kind='document' AND (v_upload.document->'prepared'->>'item' IS DISTINCT FROM v_item.id::text
               OR v_upload.document->'prepared'->>'actor' IS DISTINCT FROM v_actor
               OR (p_expected_updated_at IS NOT NULL
                   AND (v_upload.document->'prepared'->>'expected_at')::timestamptz IS DISTINCT FROM p_expected_updated_at)
               OR (v_upload.document->'prepared'->>'epoch')::integer IS DISTINCT FROM v_item.epoch
               OR (v_upload.document->'prepared'->>'expires')::timestamptz<=clock_timestamp()) THEN
                RAISE EXCEPTION 'Document replacement is not prepared or has expired' USING HINT='workspace_version_conflict';
            END IF;
            IF v_item.kind NOT IN ('file','document') THEN
                RAISE EXCEPTION USING HINT = 'file_place_invalid',
                    MESSAGE = format('file_replace_as: %s is a folder', p_item_id);
            END IF;
            -- The moment the writer read the file's content: any change since is a conflict (gugu-dev#1865).
            -- @@@legacy-shim: a writer that names only expected_version (a client released before 20261203000000) is not locked.
            IF p_expected_updated_at IS NOT NULL AND p_expected_updated_at IS DISTINCT FROM v_item.updated_at THEN
                RAISE EXCEPTION USING HINT = 'workspace_version_conflict', DETAIL = to_json(v_item.updated_at)#>>'{}',
                    MESSAGE = format('%s changed at %s, after you read it at %s: download it again (读完以后被改过,请重新下载)',
                                     v_item.filename, v_item.updated_at, p_expected_updated_at);
            END IF;
            SELECT * INTO v_blob FROM chat.file_blobs b WHERE b.id = v_upload.blob_id;
            IF v_item.kind='document' THEN
                UPDATE chat.workspace_items w SET ystate=decode(v_upload.document->'prepared'->>'state','hex'),
                    inline_text=v_upload.document->'prepared'->>'text',epoch=w.epoch+1,updated_by=v_actor,
                    content_type=v_upload.document->>'content_type',size_bytes=octet_length(v_upload.document->'prepared'->>'text')
                 WHERE w.id=v_item.id;
            ELSE
                -- A file kept on a device that gets uploaded bytes becomes a stored file.
                UPDATE chat.workspace_items w SET blob_id=v_blob.id,updated_by=v_actor,content_type=chat.file_upload_type(v_upload, v_item.filename),size_bytes=v_blob.size_bytes,
                    sha256=NULL,host_device_id=NULL,host_project_id=NULL,host_root=NULL,relative_path=NULL,width=NULL,height=NULL
                 WHERE w.id=v_item.id;
            END IF;
        END IF;
        UPDATE chat.file_blob_uploads u SET item_id=v_item.id,item_version=1,
            document=CASE WHEN v_item.kind='document' THEN jsonb_set(u.document,'{prepared}',(u.document->'prepared')-'state'-'text') ELSE u.document END
         WHERE u.staging_key=p_staging_key;
    END IF;
    RETURN QUERY
    SELECT w.id, w.chat_id, w.kind, w.filename, w.content_type, w.size_bytes, chat.file_blob_pointer(w.blob_id),
           w.source_message_ids, w.created_by, w.version, w.created_at, w.updated_at, '{}'::text[],
           w.parent_id, w.system_role, chat.workspace_path_of(w.id), w.updated_by
      FROM chat.workspace_items w
     WHERE w.id = v_item.id;
END;
$function$;
REVOKE ALL ON FUNCTION chat.file_replace_as(text,text,text,integer,timestamp with time zone) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION chat.file_replace_as(text,text,text,integer,timestamp with time zone) TO authenticated;

-- With a message: the sender's and the message's checks, then the one placement (a new file in 附件, or a whisper's
-- file) or new content for a folder file of this chat, and the message recorded on the upload.
DROP FUNCTION chat.attachment_place(text,text,text,text,text,boolean,boolean);
DROP FUNCTION chat.attachment_place_version(text,uuid,integer,text,text,text,timestamp with time zone);
CREATE FUNCTION chat.attachment_place(p_staging_key text, p_chat_id text, p_sender_user_id text, p_file_name text, p_message_id text,
    p_is_whisper boolean DEFAULT false, p_read_only boolean DEFAULT false, p_item_id uuid DEFAULT NULL::uuid,
    p_expected_version integer DEFAULT NULL::integer, p_expected_updated_at timestamp with time zone DEFAULT NULL::timestamp with time zone)
 RETURNS TABLE(item_id uuid, item_version integer, envelope text, file_blob_id uuid)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
    v_upload chat.file_blob_uploads%ROWTYPE;
    v_item chat.workspace_items%ROWTYPE;
    v_blob chat.file_blobs%ROWTYPE;
    v_item_id UUID;
    v_blob_id UUID;
    v_envelope TEXT;
BEGIN
    -- #359: quota admission before any file row lock.
    PERFORM pg_catalog.pg_advisory_xact_lock(
        pg_catalog.hashtextextended('gugu:file-transfer:quota',0));
    PERFORM chat.attachment_sender_check(p_chat_id, p_sender_user_id);
    -- The chat row before any head: placing publishes to the members, and the message locks this row next.
    PERFORM chat.lock_lines(ARRAY[p_chat_id]); -- @@@line-first: the line before the chats row (gugu-dev#2284)
    PERFORM 1 FROM chat.chats c WHERE c.id = p_chat_id FOR NO KEY UPDATE;
    IF NULLIF(p_message_id, '') IS NULL THEN
        RAISE EXCEPTION 'attachment_commit: a message id is required';
    END IF;
    SELECT * INTO v_upload FROM chat.file_blob_uploads u WHERE u.staging_key = p_staging_key FOR UPDATE;
    IF NOT FOUND OR v_upload.uploader IS DISTINCT FROM (SELECT auth.uid()::text) OR v_upload.expires_at <= now() THEN
        RAISE EXCEPTION USING HINT = 'attachment_upload_not_found',
            MESSAGE = format('no upload %s of yours is waiting to be sent', p_staging_key);
    END IF;
    IF v_upload.message_id IS NOT NULL THEN
        IF v_upload.message_id IS DISTINCT FROM p_message_id OR (p_item_id IS NOT NULL AND v_upload.item_id IS DISTINCT FROM p_item_id) THEN
            RAISE EXCEPTION USING HINT = 'attachment_upload_used',
                MESSAGE = format('upload %s was already sent as message %s', p_staging_key, v_upload.message_id);
        END IF;
        -- 同一条消息重试:同一个文件、同一段正文。
        RETURN QUERY SELECT v_upload.item_id, CASE WHEN v_upload.item_id IS NOT NULL THEN 1 END, v_upload.envelope,
                            CASE WHEN v_upload.item_id IS NULL THEN v_upload.blob_id END;
        RETURN;
    END IF;
    IF v_upload.item_id IS NOT NULL THEN
        RAISE EXCEPTION USING HINT = 'attachment_upload_used',
            MESSAGE = format('upload %s was already put in a folder: send that file instead', p_staging_key);
    END IF;
    IF p_item_id IS NOT NULL THEN
        IF COALESCE(p_is_whisper, false) THEN
            RAISE EXCEPTION USING HINT = 'file_place_invalid',
                MESSAGE = 'a whisper carries its own bytes, outside the folder: it cannot be new content of a folder file';
        END IF;
        IF COALESCE(p_read_only, false) THEN
            RAISE EXCEPTION USING HINT = 'file_place_invalid',
                MESSAGE = 'whether a file is read-only is decided when it is made: send these bytes as a new file to make them read-only';
        END IF;
        v_item := chat.workspace_item_for(p_item_id::TEXT, p_sender_user_id, true);
        IF v_item.chat_id IS DISTINCT FROM chat.workspace_require_room_member(p_chat_id, p_sender_user_id) THEN
            RAISE EXCEPTION USING HINT = 'message_file_not_here',
                MESSAGE = format('%s is in another chat''s folder: new content for it is sent in the chat whose folder holds it', v_item.filename);
        END IF;
        PERFORM chat.file_replace_as(p_staging_key, p_item_id::TEXT, p_sender_user_id, p_expected_version, p_expected_updated_at);
        v_item_id := p_item_id;
    ELSE
        SELECT p.item_id, p.file_blob_id INTO v_item_id, v_blob_id
          FROM chat.upload_place(p_staging_key, p_chat_id, p_sender_user_id, p_file_name, '附件', ARRAY[p_message_id],
                                 COALESCE(p_read_only, false), COALESCE(p_is_whisper, false)) p;
    END IF;
    IF v_item_id IS NOT NULL THEN
        v_envelope := chat.workspace_item_envelope(v_item_id);
    ELSE
        SELECT * INTO v_blob FROM chat.file_blobs b WHERE b.id = v_blob_id;
        v_envelope := chat.attachment_envelope(chat.workspace_stored_name(p_file_name), v_blob.size_bytes, v_blob.content_type);
    END IF;
    UPDATE chat.file_blob_uploads u SET message_id = p_message_id, envelope = v_envelope WHERE u.staging_key = p_staging_key;
    RETURN QUERY SELECT v_item_id, CASE WHEN v_item_id IS NOT NULL THEN 1 END, v_envelope, v_blob_id;
END;
$function$;
REVOKE ALL ON FUNCTION chat.attachment_place(text,text,text,text,text,boolean,boolean,uuid,integer,timestamp with time zone) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION chat.attachment_place(text,text,text,text,text,boolean,boolean,uuid,integer,timestamp with time zone) TO authenticated;

CREATE OR REPLACE FUNCTION chat.attachment_commit(p_staging_key text, p_message_id text, p_chat_id text, p_sender_user_id text, p_file_name text, p_to_user_ids text[] DEFAULT '{}'::text[], p_reply_to_message_id text DEFAULT NULL::text, p_thread_root_id text DEFAULT NULL::text, p_is_thread_root boolean DEFAULT false, p_is_whisper boolean DEFAULT false, p_via_app text DEFAULT NULL::text, p_caption text DEFAULT NULL::text, p_item_id uuid DEFAULT NULL::uuid, p_expected_version integer DEFAULT NULL::integer, p_send_group_id uuid DEFAULT NULL::uuid, p_send_group_size integer DEFAULT NULL::integer, p_annotations jsonb DEFAULT NULL::jsonb, p_expected_updated_at timestamp with time zone DEFAULT NULL::timestamp with time zone, p_read_only boolean DEFAULT false, p_is_sticker boolean DEFAULT false)
 RETURNS SETOF chat.messages_view
 LANGUAGE plpgsql
 SET search_path TO ''
AS $function$
DECLARE
    v_placed RECORD;
    sent chat.messages_view;
BEGIN
    IF (p_send_group_id IS NULL) <> (p_send_group_size IS NULL) OR p_send_group_size NOT BETWEEN 2 AND 10 THEN
        RAISE EXCEPTION USING HINT = 'send_group_invalid',
            MESSAGE = 'a send of several files names its group and how many files it holds (2 to 10), or neither';
    END IF;
    SELECT * INTO v_placed FROM chat.attachment_place(p_staging_key, p_chat_id, p_sender_user_id, p_file_name, p_message_id,
        COALESCE(p_is_whisper, false), COALESCE(p_read_only, false), p_item_id, p_expected_version, p_expected_updated_at);
    IF p_send_group_id IS NOT NULL THEN
        PERFORM pg_catalog.set_config('chat.send_group_message', p_message_id, true);
        PERFORM pg_catalog.set_config('chat.send_group', p_send_group_id::text || ':' || p_send_group_size::text, true);
    END IF;
    PERFORM chat.message_annotations_bind(p_message_id, p_annotations);
    SELECT * INTO STRICT sent FROM chat.send_message_idempotent(
        p_message_id, p_chat_id, p_sender_user_id, p_to_user_ids, v_placed.envelope || chat.attachment_caption_suffix(p_caption), 'attachment',
        p_reply_to_message_id, p_thread_root_id, COALESCE(p_is_thread_root, false), COALESCE(p_is_whisper, false), p_via_app,
        v_placed.item_id, v_placed.item_version, NULL, v_placed.file_blob_id, p_is_sticker);
    IF p_send_group_id IS NOT NULL THEN
        PERFORM pg_catalog.set_config('chat.send_group_message', '', true);
        PERFORM pg_catalog.set_config('chat.send_group', '', true);
    END IF;
    PERFORM chat.message_annotations_bind(NULL, NULL);
    -- A replay is the same send only with the same comments.
    IF sent.annotations IS DISTINCT FROM p_annotations THEN
        RAISE EXCEPTION 'idempotency conflict for message %', p_message_id USING ERRCODE = '23505';
    END IF;
    RETURN NEXT sent;
END;
$function$;
REVOKE ALL ON FUNCTION chat.attachment_commit(text,text,text,text,text,text[],text,text,boolean,boolean,text,text,uuid,integer,uuid,integer,jsonb,timestamp with time zone,boolean,boolean) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION chat.attachment_commit(text,text,text,text,text,text[],text,text,boolean,boolean,text,text,uuid,integer,uuid,integer,jsonb,timestamp with time zone,boolean,boolean) TO authenticated;

DROP FUNCTION chat.attachment_item_for(text,uuid,text,text,text,boolean);

NOTIFY pgrst, 'reload schema';
