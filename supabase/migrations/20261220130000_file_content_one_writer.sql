-- New content for a file a chat already has is now written by one function, chat.file_content_put, whichever way it
-- comes: uploaded bytes or a document's text (chat.file_replace_as) or a new revision a device keeps
-- (file_private.publish_revision). Before, each wrote its own UPDATE and checked on its own that the writer names the
-- content it replaces and read it last, with the same legacy shim written twice. Together with chat.folder_file_put
-- (20261220090000) a file's content now has one writer when it is made and one when it changes.
--
-- What changes, for a device's new revision of a file the chat already has (file_private.publish_revision):
--   - a revision that names no content it replaces, or names content changed since, is refused as a replacement is:
--     workspace_version_conflict, with the file's current updated_at as DETAIL (was file_transfer_conflict, no DETAIL).
--     A revision for a file of another chat, or for a folder or document, is still file_transfer_conflict.
--   - a stale revision that also asks to make the file read-only is refused as read-only first (file_transfer_invalid).
-- What changes for a replacement (chat.file_replace_as): a stale one is refused as stale before its file is checked
-- for being read-only, a folder, or a document's prepared text.
-- Rollback: ops/rollback-file-content-one-writer.sql.
SET LOCAL lock_timeout = '5s';

-- @@@file-content-put - the one UPDATE of a file's content: an upload (stored bytes, or a document's prepared text if the
-- item is a document) or what a device keeps (p_kept: its name, type, size, sha256, device, project, root, path, width,
-- height). p_same is the caller's word that the file already holds this content: checked, then nothing is written.
CREATE FUNCTION chat.file_content_put(p_item chat.workspace_items, p_actor text, p_expected_at timestamp with time zone,
    p_expected_version integer, p_same boolean, p_upload chat.file_blob_uploads, p_kept jsonb)
 RETURNS chat.workspace_items
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
    w chat.workspace_items%ROWTYPE := p_item;
    v_blob chat.file_blobs%ROWTYPE;
BEGIN
    IF (p_upload.staging_key IS NULL) = (p_kept IS NULL) THEN
        RAISE EXCEPTION 'New content for a file is an upload or what a device keeps, one of the two' USING HINT='file_place_invalid';
    END IF;
    -- A replacement says which content it replaces; one that names nothing would overwrite unseen content (gugu-dev#1865).
    -- @@@legacy-shim: a writer that names only a version (a client released before 20261203000000) is not locked.
    IF p_expected_at IS NULL AND p_expected_version IS NULL THEN
        RAISE EXCEPTION USING HINT = 'workspace_version_conflict', DETAIL = to_json(w.updated_at)#>>'{}',
            MESSAGE = 'Download the file again before replacing it (先重新下载再替换): this replacement names no updated_at';
    END IF;
    -- The moment the writer read the file's content: any change since is a conflict (gugu-dev#1865).
    IF p_expected_at IS NOT NULL AND p_expected_at IS DISTINCT FROM w.updated_at THEN
        RAISE EXCEPTION USING HINT = 'workspace_version_conflict', DETAIL = to_json(w.updated_at)#>>'{}',
            MESSAGE = format('%s changed at %s, after you read it at %s: download it again (读完以后被改过,请重新下载)',
                             w.filename, w.updated_at, p_expected_at);
    END IF;
    IF p_same THEN RETURN w; END IF;
    PERFORM chat.workspace_require_writable(w);
    IF w.kind NOT IN ('file','document') THEN
        RAISE EXCEPTION USING HINT = 'file_place_invalid', MESSAGE = format('file_content_put: %s is a folder', w.id);
    END IF;
    IF w.kind='document' THEN
        IF p_upload.document->'prepared'->>'item' IS DISTINCT FROM w.id::text
           OR p_upload.document->'prepared'->>'actor' IS DISTINCT FROM p_actor
           OR (p_expected_at IS NOT NULL AND (p_upload.document->'prepared'->>'expected_at')::timestamptz IS DISTINCT FROM p_expected_at)
           OR (p_upload.document->'prepared'->>'epoch')::integer IS DISTINCT FROM w.epoch
           OR (p_upload.document->'prepared'->>'expires')::timestamptz<=clock_timestamp() THEN
            RAISE EXCEPTION 'Document replacement is not prepared or has expired' USING HINT='workspace_version_conflict';
        END IF;
        UPDATE chat.workspace_items i SET ystate=decode(p_upload.document->'prepared'->>'state','hex'),
            inline_text=p_upload.document->'prepared'->>'text',epoch=i.epoch+1,updated_by=p_actor,
            content_type=p_upload.document->>'content_type',size_bytes=octet_length(p_upload.document->'prepared'->>'text')
         WHERE i.id=w.id RETURNING * INTO w;
    ELSIF p_kept IS NULL THEN
        -- A file kept on a device that gets uploaded bytes becomes a stored file.
        SELECT * INTO v_blob FROM chat.file_blobs b WHERE b.id = p_upload.blob_id;
        UPDATE chat.workspace_items i SET blob_id=v_blob.id,updated_by=p_actor,content_type=chat.file_upload_type(p_upload, w.filename),
            size_bytes=v_blob.size_bytes,sha256=NULL,host_device_id=NULL,host_project_id=NULL,host_root=NULL,relative_path=NULL,width=NULL,height=NULL
         WHERE i.id=w.id RETURNING * INTO w;
    ELSE
        PERFORM pg_catalog.set_config('chat.file_device_publishing',w.id::text,true);
        UPDATE chat.workspace_items i SET blob_id=NULL,size_bytes=(p_kept->>'size')::bigint,filename=p_kept->>'name',
            content_type=p_kept->>'type',updated_by=p_actor,sha256=p_kept->>'sha256',host_device_id=p_kept->>'device',
            host_project_id=p_kept->>'project',host_root=p_kept->>'root',relative_path=p_kept->>'path',
            width=(p_kept->>'width')::integer,height=(p_kept->>'height')::integer
         WHERE i.id=w.id RETURNING * INTO w;
        PERFORM pg_catalog.set_config('chat.file_device_publishing','',true);
    END IF;
    RETURN w;
END $function$;
REVOKE ALL ON FUNCTION chat.file_content_put(chat.workspace_items,text,timestamp with time zone,integer,boolean,chat.file_blob_uploads,jsonb) FROM PUBLIC, anon, authenticated, service_role;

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
        -- The same stored bytes it already holds are the same content. A file kept on a device has no blob: never the
        -- same content (IS NOT DISTINCT FROM: a NULL must not skip the write).
        PERFORM chat.file_content_put(v_item, v_actor, p_expected_updated_at, p_expected_version,
            v_item.kind = 'file' AND v_item.blob_id IS NOT NULL AND v_upload.blob_id IS NOT DISTINCT FROM v_item.blob_id,
            v_upload, NULL);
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
    w chat.workspace_items%ROWTYPE; root text:=p_root; same boolean;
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
    -- @@@line-first - the conversation's line after quota and the device, before the workspace row (gugu-dev#2284).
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
        IF w.chat_id<>g OR w.kind<>'file' THEN
            RAISE EXCEPTION 'File revision conflict' USING HINT='file_transfer_conflict';
        END IF;
        -- The revision it already names published again (same bytes, place, name and image size).
        same := w.filename=chat.workspace_stored_name(p_filename) AND w.blob_id IS NULL AND w.sha256=p_sha AND w.size_bytes=p_size
           AND w.content_type IS NOT DISTINCT FROM p_type AND w.host_device_id=p_device AND w.host_project_id=p_project
           AND w.host_root IS NOT DISTINCT FROM root AND w.relative_path IS NOT DISTINCT FROM p_path
           AND w.width IS NOT DISTINCT FROM v_width AND w.height IS NOT DISTINCT FROM v_height
           -- Asking a writable file to be read-only is not the same revision; a read-only file republished as it is, is.
           AND (w.read_only OR NOT COALESCE(p_read_only,false));
        IF NOT same AND COALESCE(p_read_only,false) THEN
            RAISE EXCEPTION 'Whether a file is read-only is decided when it is made' USING HINT='file_transfer_invalid';
        END IF;
        w := chat.file_content_put(w, author, p_expected_at, p_expected, same, NULL,
            jsonb_build_object('name',p_filename,'type',p_type,'size',p_size,'sha256',p_sha,'device',p_device,'project',p_project,
                'root',root,'path',p_path,'width',v_width,'height',v_height));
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

NOTIFY pgrst, 'reload schema';
