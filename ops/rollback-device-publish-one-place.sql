-- Roll back 20261220090000_device_publish_one_place: file_private.publish_revision again makes a device's new file with its own INSERT, and a commit, a
-- share, a forward and a device's publication again each write their own message, with their own check of a send of
-- several files. chat.attachment_message is dropped and chat.folder_file_put takes stored bytes or text only, as its four
-- callers call it. Each function is restored as it was, with its grants. Run on that schema only.
BEGIN;
SET LOCAL lock_timeout = '5s';
SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('gugu:foundation-install:v1', 0));
DO $order$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM gugu_install.releases WHERE version = '20261220090000_device_publish_one_place')
       OR EXISTS (SELECT 1 FROM gugu_install.releases WHERE version <> 'foundation-v1' AND version > '20261220090000_device_publish_one_place') THEN
        RAISE EXCEPTION '20261220090000_device_publish_one_place rollback requires its release and no later release';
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

DO $patch$
DECLARE
    v_call record;
    v_definition text;
BEGIN
    FOR v_call IN SELECT * FROM (VALUES
        ('chat.upload_place(text,text,text,text,text,text[],boolean,boolean)', $a$        p_source_message_ids, p_read_only, NULL);$a$),
        ('chat.attachment_copy_put(text,text,text,text,uuid,text,text,boolean)', $a$        ARRAY[p_message_id], p_read_only, NULL);$a$),
        ('chat.workspace_copy_as(text,text,text,text)', $a$ END, '{}', false, NULL);$a$),
        ('chat.workspace_create_document_as(text,text,text,text,text,text[],text,boolean)', $a$        p_source_message_ids, p_read_only, NULL);$a$)
    ) AS c(fn, anchor) LOOP
        v_definition := pg_get_functiondef(v_call.fn::regprocedure);
        IF (length(v_definition) - length(replace(v_definition, v_call.anchor, ''))) / length(v_call.anchor) <> 1 THEN
            RAISE EXCEPTION '% has an unexpected body; refusing a partial rollback', v_call.fn;
        END IF;
        EXECUTE replace(v_definition, v_call.anchor, replace(v_call.anchor, ', NULL);', ');'));
    END LOOP;
END $patch$;
REVOKE ALL ON FUNCTION chat.upload_place(text,text,text,text,text,text[],boolean,boolean) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION chat.attachment_copy_put(text,text,text,text,uuid,text,text,boolean) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION chat.workspace_copy_as(text,text,text,text) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION chat.workspace_copy_as(text,text,text,text) TO authenticated;
REVOKE ALL ON FUNCTION chat.workspace_create_document_as(text,text,text,text,text,text[],text,boolean) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION chat.workspace_create_document_as(text,text,text,text,text,text[],text,boolean) TO authenticated;
DROP FUNCTION chat.folder_file_put(text,text,text,text,uuid,text,text,text[],boolean,jsonb);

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

CREATE OR REPLACE FUNCTION chat.attachment_share(p_item_id uuid, p_message_id text, p_chat_id text, p_sender_user_id text, p_to_user_ids text[] DEFAULT '{}'::text[], p_reply_to_message_id text DEFAULT NULL::text, p_thread_root_id text DEFAULT NULL::text, p_is_thread_root boolean DEFAULT false, p_via_app text DEFAULT NULL::text, p_caption text DEFAULT NULL::text, p_text text DEFAULT NULL::text, p_read_only boolean DEFAULT false, p_send_group_id uuid DEFAULT NULL::uuid, p_send_group_size integer DEFAULT NULL::integer, p_is_sticker boolean DEFAULT false)
 RETURNS SETOF chat.messages_view
 LANGUAGE plpgsql
 SET search_path TO ''
AS $function$
DECLARE
    v_placed RECORD;
BEGIN
    IF (p_send_group_id IS NULL) <> (p_send_group_size IS NULL) OR p_send_group_size NOT BETWEEN 2 AND 10 THEN
        RAISE EXCEPTION USING HINT = 'send_group_invalid',
            MESSAGE = 'a send of several files names its group and how many files it holds (2 to 10), or neither';
    END IF;
    SELECT * INTO v_placed FROM chat.attachment_place_share(p_item_id, p_chat_id, p_sender_user_id, p_message_id, p_text, p_read_only);
    IF p_send_group_id IS NOT NULL THEN
        PERFORM pg_catalog.set_config('chat.send_group_message', p_message_id, true);
        PERFORM pg_catalog.set_config('chat.send_group', p_send_group_id::text || ':' || p_send_group_size::text, true);
    END IF;
    RETURN QUERY
    SELECT * FROM chat.send_message_idempotent(
        p_message_id, p_chat_id, p_sender_user_id, p_to_user_ids, v_placed.envelope || chat.attachment_caption_suffix(p_caption), 'attachment',
        p_reply_to_message_id, p_thread_root_id, COALESCE(p_is_thread_root, false), false, p_via_app,
        v_placed.item_id, v_placed.item_version, NULL, NULL, p_is_sticker);
    IF p_send_group_id IS NOT NULL THEN
        PERFORM pg_catalog.set_config('chat.send_group_message', '', true);
        PERFORM pg_catalog.set_config('chat.send_group', '', true);
    END IF;
END;
$function$;
REVOKE ALL ON FUNCTION chat.attachment_share(uuid,text,text,text,text[],text,text,boolean,text,text,text,boolean,uuid,integer,boolean) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION chat.attachment_share(uuid,text,text,text,text[],text,text,boolean,text,text,text,boolean,uuid,integer,boolean) TO authenticated;

CREATE OR REPLACE FUNCTION chat.attachment_forward(p_source_message_id text, p_message_id text, p_chat_id text, p_sender_user_id text, p_to_user_ids text[] DEFAULT '{}'::text[], p_thread_root_id text DEFAULT NULL::text, p_is_thread_root boolean DEFAULT false, p_is_whisper boolean DEFAULT false, p_send_group_id uuid DEFAULT NULL::uuid, p_send_group_size integer DEFAULT NULL::integer, p_text text DEFAULT NULL::text, p_caption text DEFAULT NULL::text)
 RETURNS SETOF chat.messages_view
 LANGUAGE plpgsql
 SET search_path TO ''
AS $function$
DECLARE
    v_existing chat.messages%ROWTYPE;
    v_placed RECORD;
    v_source_text TEXT;
    v_caption TEXT;
BEGIN
    IF (p_send_group_id IS NULL) <> (p_send_group_size IS NULL) OR p_send_group_size NOT BETWEEN 2 AND 10 THEN
        RAISE EXCEPTION USING HINT = 'send_group_invalid',
            MESSAGE = 'a send of several files names its group and how many files it holds (2 to 10), or neither';
    END IF;
    PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('chat.attachment_forward:' || p_message_id, 0));
    SELECT * INTO v_existing FROM chat.messages m WHERE m.id = p_message_id;
    IF FOUND THEN
        RETURN QUERY SELECT * FROM chat.send_message_idempotent(
            p_message_id, p_chat_id, p_sender_user_id, COALESCE(p_to_user_ids, '{}'), v_existing.content, 'attachment',
            NULL, p_thread_root_id, COALESCE(p_is_thread_root, false), COALESCE(p_is_whisper, false), NULL,
            v_existing.file_item_id, v_existing.file_version, p_source_message_id, v_existing.file_blob_id);
        RETURN;
    END IF;
    -- 先以调用者的身份读原消息(消息表的 RLS:看不到的历史、没发给你的悄悄话都读不到),与客户端 forwardCanonicalMessage
    -- 同一条判据(gugu apps/desktop/src/lib/chatCanonicalStorage.ts):读的是登录的那个人,以自己的 agent 转也一样。
    -- 撤回的由 definer 那一半拒。
    SELECT m.content INTO v_source_text FROM chat.messages m WHERE m.id = p_source_message_id AND m.deleted_at IS NULL;
    IF NOT FOUND THEN
        RAISE EXCEPTION USING HINT = 'attachment_source_not_found',
            MESSAGE = format('message %s is not one you can read', p_source_message_id);
    END IF;
    SELECT * INTO v_placed FROM chat.attachment_place_forward(p_source_message_id, p_chat_id, p_sender_user_id, p_message_id, COALESCE(p_is_whisper, false), p_text);
    v_caption := CASE WHEN p_caption IS NULL THEN chat.attachment_caption_of(v_source_text) ELSE chat.attachment_caption_suffix(p_caption) END;
    IF p_send_group_id IS NOT NULL THEN
        PERFORM pg_catalog.set_config('chat.send_group_message', p_message_id, true);
        PERFORM pg_catalog.set_config('chat.send_group', p_send_group_id::text || ':' || p_send_group_size::text, true);
    END IF;
    RETURN QUERY
    SELECT * FROM chat.send_message_idempotent(
        p_message_id, p_chat_id, p_sender_user_id, COALESCE(p_to_user_ids, '{}'), v_placed.envelope || v_caption, 'attachment',
        NULL, p_thread_root_id, COALESCE(p_is_thread_root, false), COALESCE(p_is_whisper, false), NULL,
        v_placed.item_id, v_placed.item_version, p_source_message_id, v_placed.file_blob_id);
    IF p_send_group_id IS NOT NULL THEN
        PERFORM pg_catalog.set_config('chat.send_group_message', '', true);
        PERFORM pg_catalog.set_config('chat.send_group', '', true);
    END IF;
END;
$function$;
REVOKE ALL ON FUNCTION chat.attachment_forward(text,text,text,text,text[],text,boolean,boolean,uuid,integer,text,text) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION chat.attachment_forward(text,text,text,text,text[],text,boolean,boolean,uuid,integer,text,text) TO authenticated;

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
        INSERT INTO chat.workspace_items(id,chat_id,kind,filename,content_type,size_bytes,created_by,parent_id,
            sha256,host_device_id,host_project_id,host_root,relative_path,width,height,read_only)
        VALUES(p_item,g,'file',p_filename,p_type,p_size,author,p_parent,
            p_sha,p_device,p_project,root,p_path,v_width,v_height,COALESCE(p_read_only,false)) RETURNING * INTO w;
    END IF;
    RETURN jsonb_build_object('item_id',p_item,'version',1,'sha256',p_sha,'size_bytes',p_size,'envelope',chat.workspace_item_envelope(p_item),
        'updated_at',w.updated_at);
END $function$;
REVOKE ALL ON FUNCTION file_private.publish_revision(uuid,text,text,text,text,text,bigint,text,text,integer,uuid,integer,integer,timestamp with time zone,boolean,text,text) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION file_private.publish_revision(uuid,text,text,text,text,text,bigint,text,text,integer,uuid,integer,integer,timestamp with time zone,boolean,text,text) TO authenticated;

CREATE OR REPLACE FUNCTION chat.file_device_publish(p_item uuid, p_chat text, p_device text, p_path text, p_sha text, p_size bigint, p_filename text, p_type text, p_expected integer DEFAULT NULL::integer, p_parent uuid DEFAULT NULL::uuid, p_message jsonb DEFAULT NULL::jsonb, p_project text DEFAULT NULL::text, p_width integer DEFAULT NULL::integer, p_height integer DEFAULT NULL::integer, p_expected_at timestamp with time zone DEFAULT NULL::timestamp with time zone, p_root text DEFAULT NULL::text, p_actor text DEFAULT NULL::text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SET search_path TO ''
AS $function$
DECLARE revision jsonb; message jsonb; sender text;
    send_group uuid; send_size integer;
BEGIN
    IF p_message IS NOT NULL THEN
        IF p_actor IS NOT NULL THEN
            RAISE EXCEPTION USING ERRCODE='22023', MESSAGE='The message supplies the author for a file sent with a message';
        END IF;
        IF jsonb_typeof(p_message) IS DISTINCT FROM 'object' OR COALESCE((p_message->>'is_whisper')::boolean,false) THEN
            RAISE EXCEPTION 'A local project publication cannot be a whisper' USING HINT='file_transfer_denied';
        END IF;
        sender:=COALESCE(NULLIF(p_message->>'sender_user_id',''),auth.uid()::text);
        IF NOT chat.can_act_as(sender,p_chat) THEN
            RAISE EXCEPTION 'A project file can be sent only as yourself or your own agent in this chat' USING ERRCODE='42501',HINT='file_transfer_denied';
        END IF;
        IF p_message ? 'is_sticker' AND jsonb_typeof(p_message->'is_sticker') IS DISTINCT FROM 'boolean' THEN
            RAISE EXCEPTION USING ERRCODE='22023', MESSAGE='is_sticker must be a boolean';
        END IF;
        -- The native publisher receives the same send metadata as attachment_commit. Validate it before
        -- publishing a revision; never leave an indexed file behind for an invalid message.
        IF p_message->>'send_group_id' IS NOT NULL OR p_message->>'send_group_size' IS NOT NULL THEN
            IF jsonb_typeof(p_message->'send_group_id') IS DISTINCT FROM 'string'
               OR jsonb_typeof(p_message->'send_group_size') IS DISTINCT FROM 'number' THEN
                RAISE EXCEPTION 'A send needs its UUID and a file count from 2 to 10' USING HINT='send_group_invalid';
            END IF;
            BEGIN
                send_group := (p_message->>'send_group_id')::uuid;
                send_size := (p_message->>'send_group_size')::integer;
            EXCEPTION WHEN invalid_text_representation OR numeric_value_out_of_range THEN
                RAISE EXCEPTION 'A send needs its UUID and a file count from 2 to 10' USING HINT='send_group_invalid';
            END;
            IF send_size NOT BETWEEN 2 AND 10 THEN
                RAISE EXCEPTION 'A send needs its UUID and a file count from 2 to 10' USING HINT='send_group_invalid';
            END IF;
        END IF;
    ELSE
        sender:=p_actor;
    END IF;
    revision:=file_private.publish_revision(p_item,p_chat,p_device,p_project,p_path,p_sha,p_size,p_filename,p_type,p_expected,p_parent,p_width,p_height,p_expected_at,COALESCE((p_message->>'read_only')::boolean,false),p_root,sender);
    IF p_message IS NOT NULL THEN
        IF send_group IS NOT NULL THEN
            PERFORM pg_catalog.set_config('chat.send_group_message', p_message->>'message_id', true);
            PERFORM pg_catalog.set_config('chat.send_group', send_group::text || ':' || send_size::text, true);
        END IF;
        SELECT to_jsonb(sent) INTO message FROM chat.send_message_idempotent(
            p_message->>'message_id',p_chat,sender,CASE WHEN jsonb_typeof(p_message->'to_user_ids')<>'null' THEN ARRAY(SELECT jsonb_array_elements_text(p_message->'to_user_ids')) END,
            (revision->>'envelope')||chat.attachment_caption_suffix(p_message->>'caption'),
            'attachment',p_message->>'reply_to_message_id',p_message->>'thread_root_id',COALESCE((p_message->>'is_thread_root')::boolean,false),
            false,p_message->>'via_app',p_item,1,
            p_is_sticker => COALESCE((p_message->>'is_sticker')::boolean,false)
        ) AS sent;
        IF send_group IS NOT NULL THEN
            PERFORM pg_catalog.set_config('chat.send_group_message', '', true);
            PERFORM pg_catalog.set_config('chat.send_group', '', true);
        END IF;
        PERFORM file_private.link_project_message(p_item,message->>'id');
    END IF;
    RETURN (revision-'envelope')||CASE WHEN message IS NULL THEN '{}'::jsonb ELSE jsonb_build_object('message',message) END;
END $function$;
REVOKE ALL ON FUNCTION chat.file_device_publish(uuid,text,text,text,text,bigint,text,text,integer,uuid,jsonb,text,integer,integer,timestamp with time zone,text,text) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION chat.file_device_publish(uuid,text,text,text,text,bigint,text,text,integer,uuid,jsonb,text,integer,integer,timestamp with time zone,text,text) TO authenticated;

DROP FUNCTION chat.attachment_message(text,text,text,text[],text,text,text,boolean,boolean,text,uuid,integer,text,uuid,boolean,jsonb,jsonb);
DELETE FROM gugu_install.releases WHERE version = '20261220090000_device_publish_one_place';
NOTIFY pgrst, 'reload schema';
COMMIT;
