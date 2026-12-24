-- Rollback of 20261219182000_service_signed_download: no download for an account; the member's download takes its
-- post-authorization step inline again (the 20261203100000 text).
BEGIN;
SET LOCAL lock_timeout = '5s';
SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('gugu:foundation-install:v1', 0));
DO $order$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM gugu_install.releases WHERE version = '20261219182000_service_signed_download')
       OR EXISTS (SELECT 1 FROM gugu_install.releases WHERE version <> 'foundation-v1' AND version > '20261219182000_service_signed_download') THEN
        RAISE EXCEPTION '20261219182000_service_signed_download rollback requires its release and no later release';
    END IF;
END $order$;

CREATE OR REPLACE FUNCTION chat.file_transfer_download_as_pending_base(p_ref jsonb, p_as text, p_id uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE actor text:=chat.workspace_actor_for(p_as); c record; r jsonb; b uuid; o chat.file_transfer_storage%ROWTYPE;
    v chat.file_transfer_reservations%ROWTYPE; g text; message text:=p_ref->>'message_id';
BEGIN
    PERFORM pg_advisory_xact_lock(hashtextextended('gugu:file-download:'||p_id::text,0));
    r:=chat.file_resolve_as(p_ref,actor);
    IF r->>'status'<>'ready' THEN RETURN r; END IF;
    IF r->>'source'='local' THEN RETURN r||jsonb_build_object('status','pending'); END IF;
    -- A text document has no object to sign: its text is answered by the file service (the edge reads it).
    IF (r->>'live_document')::boolean IS TRUE THEN RETURN r||jsonb_build_object('status','live-document'); END IF;
    SELECT r->>'bucket_id' AS bucket_id,r->>'object_name' AS object_name INTO c;
    g:=chat.file_transfer_group(r->>'chat_id');
    SELECT * INTO o FROM chat.file_transfer_storage WHERE bucket_id=c.bucket_id AND object_name=c.object_name;
    IF NOT FOUND THEN
        SELECT id INTO b FROM chat.file_blobs WHERE bucket_id=c.bucket_id AND object_name=c.object_name;
        IF b IS NOT NULL THEN PERFORM chat.file_transfer_track(b,g,actor);
        ELSE
            IF r->>'size_bytes' IS NULL THEN RAISE EXCEPTION 'Historical file length must be verified before signing' USING HINT='file_transfer_unavailable'; END IF;
            INSERT INTO chat.file_transfer_storage(bucket_id,object_name,size_bytes,owner_account)
            VALUES(c.bucket_id,c.object_name,(r->>'size_bytes')::bigint,chat.file_transfer_account(actor));
        END IF;
        SELECT * INTO o FROM chat.file_transfer_storage WHERE bucket_id=c.bucket_id AND object_name=c.object_name;
    END IF;
    -- Reuse the existing per-blob GC fence; retention locks only this reference.
    IF o.blob_id IS NOT NULL THEN PERFORM chat.file_blob_take(o.blob_id); END IF;
    SELECT * INTO o FROM chat.file_transfer_storage WHERE id=o.id FOR SHARE;
    PERFORM 1 FROM chat.file_transfer_storage_refs WHERE storage_id=o.id AND chat_id=g FOR UPDATE;
    IF EXISTS(SELECT 1 FROM chat.file_transfer_storage_refs WHERE storage_id=o.id AND chat_id=g AND expired_at IS NOT NULL) THEN
        RETURN r||jsonb_build_object('status','expired');
    END IF;
    IF o.state<>'ready' OR o.size_bytes IS NULL THEN RAISE EXCEPTION 'Verified file size is unavailable' USING HINT='file_transfer_unavailable'; END IF;
    IF g IS NOT NULL THEN
        INSERT INTO chat.file_transfer_storage_refs(storage_id,chat_id,account_id)
        VALUES(o.id,g,chat.file_transfer_account(actor)) ON CONFLICT DO NOTHING;
    END IF;
    v:=chat.file_transfer_reserve(p_id,'download',auth.uid()::text,g,greatest(1,o.size_bytes),'object:'||o.id::text);
    IF v.expires_at<=now() OR v.state='settled' THEN
        RAISE EXCEPTION 'Download authorization expired; use a new request identifier' USING HINT='file_transfer_expired';
    END IF;
    -- An approved fresh server request is activity; retries and provider logs are not.
    IF v.state='reserved' THEN
        UPDATE chat.file_transfer_storage_refs SET last_download_at=now() WHERE storage_id=o.id AND chat_id=g AND expired_at IS NULL;
    END IF;
    UPDATE chat.file_transfer_reservations SET state='issued' WHERE id=v.id;
    RETURN r||jsonb_build_object('status','ready','message_id',COALESCE(r->>'message_id',message),'size_bytes',o.size_bytes,'storage_id',o.id,'download_id',v.id,'signed_at',v.created_at,'expires_at',v.expires_at);
END $function$;
ALTER FUNCTION chat.file_transfer_download_as_pending_base(jsonb,text,uuid) OWNER TO postgres;
REVOKE ALL ON FUNCTION chat.file_transfer_download_as_pending_base(jsonb,text,uuid) FROM PUBLIC,anon,authenticated,service_role;
DROP FUNCTION chat.file_transfer_download_for(text,text,text,uuid);
DROP FUNCTION chat.file_transfer_issue_download(uuid,text,text,text,text,text,bigint);
DELETE FROM gugu_install.releases WHERE version = '20261219182000_service_signed_download';
NOTIFY pgrst, 'reload schema';
COMMIT;
