-- A device's upload of the file it keeps is an upload like any other: after it settles on the file, the same import
-- `place` runs (chat.workspace_ingest_upload) turns text the edge classified as a document into a live document.
-- Keep the function identity and grants. Rollback in ops/rollback-device-upload-settle-imports-document.sql.
SET LOCAL lock_timeout = '5s';

CREATE TABLE chat_private.device_upload_settle_predecessor (definition text NOT NULL, acl aclitem[] NOT NULL);
REVOKE ALL ON chat_private.device_upload_settle_predecessor FROM PUBLIC, anon, authenticated, service_role;
INSERT INTO chat_private.device_upload_settle_predecessor
SELECT pg_get_functiondef(p.oid), COALESCE(p.proacl, acldefault('f', p.proowner)) FROM pg_proc p
 WHERE p.oid = 'chat.file_device_upload_settle(uuid,text)'::regprocedure;

CREATE OR REPLACE FUNCTION chat.file_device_upload_settle(p_item uuid, p_staging_key text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE w chat.workspace_items%ROWTYPE; u chat.file_blob_uploads%ROWTYPE; b chat.file_blobs%ROWTYPE;
BEGIN
    -- #359: quota admission before any file row lock.
    PERFORM pg_catalog.pg_advisory_xact_lock(
        pg_catalog.hashtextextended('gugu:file-transfer:quota',0));
    -- @@@line-first - the item's conversation line after quota, before its row (gugu-dev#2284).
    PERFORM chat.lock_item_line(p_item);
    SELECT * INTO w FROM chat.workspace_items WHERE id=p_item FOR UPDATE;
    SELECT * INTO u FROM chat.file_blob_uploads WHERE staging_key=p_staging_key AND uploader=auth.uid()::text;
    -- Settled already (a retry): the file holds these bytes, or became the document they were read as.
    IF w.host_device_id IS NULL AND (w.blob_id IS NOT NULL AND w.blob_id=u.blob_id OR w.kind='document' AND u.item_id=w.id) THEN
        RETURN jsonb_build_object('status','stored','item_id',w.id,'updated_at',w.updated_at);
    END IF;
    IF w.host_device_id IS NULL OR NOT EXISTS(SELECT 1 FROM identity.gugu_devices d WHERE d.device_id=w.host_device_id AND d.user_id=auth.uid()) THEN
        RAISE EXCEPTION 'Only the device that keeps a file uploads it for its readers' USING HINT='file_transfer_denied';
    END IF;
    -- The upload was made for this file's chat (its quota scope), by its holder as a member there.
    PERFORM chat.file_managed_upload_scope(p_staging_key,auth.uid()::text,w.chat_id,NULL);
    u:=chat.file_upload_take(p_staging_key);
    IF u.item_id IS NOT NULL AND u.item_id IS DISTINCT FROM w.id THEN
        RAISE EXCEPTION USING HINT = 'attachment_upload_used', MESSAGE = format('upload %s was already placed elsewhere', p_staging_key);
    END IF;
    SELECT * INTO b FROM chat.file_blobs WHERE id=u.blob_id;
    IF b.sha256 IS DISTINCT FROM w.sha256 OR b.size_bytes IS DISTINCT FROM w.size_bytes THEN
        RAISE EXCEPTION 'The uploaded bytes are not this file''s: sha256 % and % bytes, not % and % bytes',
            COALESCE(b.sha256,'(none yet)'),b.size_bytes,w.sha256,w.size_bytes USING HINT='file_transfer_upload_mismatch';
    END IF;
    PERFORM pg_catalog.set_config('chat.file_device_uploading',w.id::text,true);
    UPDATE chat.workspace_items SET blob_id=b.id,sha256=NULL,host_device_id=NULL,host_project_id=NULL,host_root=NULL,
        relative_path=NULL,width=NULL,height=NULL
     WHERE id=w.id RETURNING * INTO w;
    PERFORM pg_catalog.set_config('chat.file_device_uploading','',true);
    UPDATE chat.file_blob_uploads SET item_id=w.id,item_version=1 WHERE staging_key=p_staging_key;
    -- From here it is an upload placed on the file, read by the one upload classifier as `place` reads one: text within
    -- the live-text limit (the edge registered it under the file's name) becomes a live document.
    PERFORM chat.workspace_ingest_upload(p_staging_key);
    SELECT * INTO w FROM chat.workspace_items WHERE id=w.id;
    RETURN jsonb_build_object('status','stored','item_id',w.id,'updated_at',w.updated_at);
END $function$;
ALTER FUNCTION chat.file_device_upload_settle(uuid, text) OWNER TO postgres;
REVOKE ALL ON FUNCTION chat.file_device_upload_settle(uuid, text) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION chat.file_device_upload_settle(uuid, text) TO authenticated;
