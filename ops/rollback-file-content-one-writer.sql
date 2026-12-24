-- Roll back 20261220130000_file_content_one_writer: chat.file_replace_as and file_private.publish_revision again each write a file's new content with
-- their own UPDATE and their own check that the writer read it last (a device's stale revision again answers
-- file_transfer_conflict), and chat.file_content_put is dropped. Each function is restored as it was, with its grants.
-- Run on that schema only.
BEGIN;
SET LOCAL lock_timeout = '5s';
SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('gugu:foundation-install:v1', 0));
DO $order$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM gugu_install.releases WHERE version = '20261220130000_file_content_one_writer')
       OR EXISTS (SELECT 1 FROM gugu_install.releases WHERE version <> 'foundation-v1' AND version > '20261220130000_file_content_one_writer') THEN
        RAISE EXCEPTION '20261220130000_file_content_one_writer rollback requires its release and no later release';
    END IF;
END $order$;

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
        -- A replacement says which content it replaces; one that names nothing would overwrite unseen content.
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
            -- The moment the writer read the file's content: any change since is a conflict.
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

CREATE OR REPLACE FUNCTION file_private.publish_revision(p_item uuid, p_chat text, p_device text, p_project text, p_path text, p_sha text, p_size bigint, p_filename text, p_type text, p_expected integer DEFAULT NULL::integer, p_parent uuid DEFAULT NULL::uuid, p_width integer DEFAULT NULL::integer, p_height integer DEFAULT NULL::integer, p_expected_at timestamp with time zone DEFAULT NULL::timestamp with time zone, p_read_only boolean DEFAULT false, p_root text DEFAULT NULL::text, p_actor text DEFAULT NULL::text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE g text:=chat.workspace_require_room_member(p_chat,chat.workspace_actor_for(auth.uid()::text));
    author text:=COALESCE(p_actor,auth.uid()::text);
    w chat.workspace_items%ROWTYPE; root text:=p_root;
    v_width integer:=CASE WHEN p_width IS NOT NULL AND p_height IS NOT NULL THEN p_width END;
    v_height integer:=CASE WHEN p_width IS NOT NULL AND p_height IS NOT NULL THEN p_height END;
BEGIN
    -- This helper also has an authenticated execute grant; account/device custody never uses the author.
    IF p_actor IS NOT NULL AND NOT chat.can_act_as(author,p_chat) THEN
        RAISE EXCEPTION 'A project file can be published only as yourself or your own agent in this chat' USING ERRCODE='42501',HINT='file_transfer_denied';
    END IF;
    -- #359: quota admission before any file row lock.
    PERFORM pg_catalog.pg_advisory_xact_lock(
        pg_catalog.hashtextextended('gugu:file-transfer:quota',0));
    PERFORM 1 FROM identity.gugu_devices WHERE device_id=p_device AND user_id=auth.uid() FOR KEY SHARE;
    IF NOT FOUND THEN RAISE EXCEPTION 'A local revision is published by the device that keeps it' USING HINT='file_transfer_denied'; END IF;
    -- @@@line-first - the conversation's line after quota and the device, before the workspace row.
    PERFORM chat.lock_lines(ARRAY[p_chat]);
    IF (p_width IS NULL)<>(p_height IS NULL) THEN
        RAISE EXCEPTION 'An image size has both a width and a height' USING HINT='file_transfer_invalid';
    END IF;
    IF NULLIF(p_project,'') IS NULL THEN
        RAISE EXCEPTION 'A local revision names the project that keeps it, or device-store' USING HINT='file_transfer_invalid';
    END IF;
    -- @@@legacy-shim - a device publishes a copy it made in its device store (device-store): the file is the bytes as
    -- they were sent. A project of the device names a file in that project's own folder, which keeps changing; only
    -- clients released before device-store snapshots (0.3.15 and older) publish one. Refused once those are under 5%
    -- of 14 days' heartbeats.
    IF p_project='device-store' AND p_root IS NOT NULL THEN
        RAISE EXCEPTION 'A file in the device store has no project root' USING HINT='file_transfer_invalid';
    END IF;
    SELECT * INTO w FROM chat.workspace_items WHERE id=p_item FOR UPDATE;
    -- @@@legacy-shim - a publisher released before this change reports no root: the root already known for the same
    -- device and project stays. Dropped with the other shims once 0.3.15 and older are under 5% of 14 days' heartbeats.
    IF root IS NULL AND w.host_device_id=p_device AND w.host_project_id=p_project THEN root:=w.host_root; END IF;
    IF w.id IS NOT NULL THEN
        -- @@@legacy-shim: a publisher that names only p_expected (a version) is not locked.
        IF w.chat_id<>g OR w.kind<>'file' OR (p_expected_at IS NOT NULL AND w.updated_at IS DISTINCT FROM p_expected_at)
           OR (p_expected_at IS NULL AND p_expected IS NULL) THEN
            RAISE EXCEPTION 'File revision conflict' USING HINT='file_transfer_conflict';
        END IF;
        -- The revision it already names published again (same bytes, place, name and image size): nothing changes.
        IF w.filename=chat.workspace_stored_name(p_filename) AND w.blob_id IS NULL AND w.sha256=p_sha AND w.size_bytes=p_size
           AND w.content_type IS NOT DISTINCT FROM p_type AND w.host_device_id=p_device AND w.host_project_id=p_project
           AND w.host_root IS NOT DISTINCT FROM root AND w.relative_path IS NOT DISTINCT FROM p_path
           AND w.width IS NOT DISTINCT FROM v_width AND w.height IS NOT DISTINCT FROM v_height
           -- Asking a writable file to be read-only is not the same revision; a read-only file republished as it is, is.
           AND (w.read_only OR NOT COALESCE(p_read_only,false)) THEN
            RETURN jsonb_build_object('item_id',p_item,'version',1,'sha256',p_sha,'size_bytes',p_size,'envelope',chat.workspace_item_envelope(p_item),
                'updated_at',w.updated_at);
        END IF;
        IF COALESCE(p_read_only,false) THEN
            RAISE EXCEPTION 'Whether a file is read-only is decided when it is made' USING HINT='file_transfer_invalid';
        END IF;
        PERFORM chat.workspace_require_writable(w);
        PERFORM pg_catalog.set_config('chat.file_device_publishing',p_item::text,true);
        UPDATE chat.workspace_items SET blob_id=NULL,size_bytes=p_size,filename=p_filename,content_type=p_type,updated_by=author,
            sha256=p_sha,host_device_id=p_device,host_project_id=p_project,host_root=root,relative_path=p_path,width=v_width,height=v_height
         WHERE id=w.id RETURNING * INTO w;
        PERFORM pg_catalog.set_config('chat.file_device_publishing','',true);
    ELSE
        IF p_expected IS NOT NULL OR p_expected_at IS NOT NULL THEN RAISE EXCEPTION 'File revision conflict' USING HINT='file_transfer_conflict'; END IF;
        -- No parent is the chat's root, named as such; the client names its folder by id (gugu (d) makes it required).
        PERFORM chat.folder_file_put(p_chat, author, COALESCE(p_parent::text, ''), p_filename, NULL, p_type, NULL, '{}',
            COALESCE(p_read_only,false), jsonb_build_object('item',p_item,'device',p_device,'project',p_project,'root',root,
                'path',p_path,'sha256',p_sha,'size',p_size,'width',v_width,'height',v_height));
        SELECT * INTO w FROM chat.workspace_items WHERE id=p_item;
    END IF;
    RETURN jsonb_build_object('item_id',p_item,'version',1,'sha256',p_sha,'size_bytes',p_size,'envelope',chat.workspace_item_envelope(p_item),
        'updated_at',w.updated_at);
END $function$;
REVOKE ALL ON FUNCTION file_private.publish_revision(uuid,text,text,text,text,text,bigint,text,text,integer,uuid,integer,integer,timestamp with time zone,boolean,text,text) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION file_private.publish_revision(uuid,text,text,text,text,text,bigint,text,text,integer,uuid,integer,integer,timestamp with time zone,boolean,text,text) TO authenticated;

DROP FUNCTION chat.file_content_put(chat.workspace_items,text,timestamp with time zone,integer,boolean,chat.file_blob_uploads,jsonb);
DELETE FROM gugu_install.releases WHERE version = '20261220130000_file_content_one_writer';
NOTIFY pgrst, 'reload schema';
COMMIT;
