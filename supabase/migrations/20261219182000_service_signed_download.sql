-- A download for an account, booked by a server holding the service key: one stored object, named by its place
-- (bucket, object), charged to the account the server names exactly as that account's own download is.
--   1. chat.file_transfer_issue_download: the step of a download after the reader is authorized, taken out of
--      chat.file_transfer_download_as_pending_base unchanged (track the object, take its GC fence, refuse an expired
--      conversation copy, record the conversation's reference, reserve the verified length, mark the reservation
--      issued). The member's download (and every path through chat.file_transfer_download_as) now calls it. No API role
--      may call it.
--   2. chat.file_transfer_download_for(account, bucket, object, id), service role only: books the download through that
--      same step for the account, which must exist and be neither deleted nor banned. Who may read the object is the
--      caller's decision. The answer is the row the attachments signer needs (signTransferDownload).
-- No conversation is charged: the caller names an object, not the conversation it was read in, and one object can be
-- held in several. The account and global budgets, the signature rate and their refusals are a member's own.
-- ops/rollback-service-signed-download.sql puts back the 20261203100000 text of the member's download.
SET LOCAL lock_timeout = '5s';

CREATE FUNCTION chat.file_transfer_issue_download(p_id uuid, p_account text, p_actor text, p_group text,
    p_bucket_id text, p_object_name text, p_size_bytes bigint)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE b uuid; o chat.file_transfer_storage%ROWTYPE; v chat.file_transfer_reservations%ROWTYPE; g text:=p_group;
BEGIN
    SELECT * INTO o FROM chat.file_transfer_storage WHERE bucket_id=p_bucket_id AND object_name=p_object_name;
    IF NOT FOUND THEN
        SELECT id INTO b FROM chat.file_blobs WHERE bucket_id=p_bucket_id AND object_name=p_object_name;
        IF b IS NOT NULL THEN PERFORM chat.file_transfer_track(b,g,p_actor);
        ELSE
            IF p_size_bytes IS NULL THEN RAISE EXCEPTION 'Historical file length must be verified before signing' USING HINT='file_transfer_unavailable'; END IF;
            INSERT INTO chat.file_transfer_storage(bucket_id,object_name,size_bytes,owner_account)
            VALUES(p_bucket_id,p_object_name,p_size_bytes,chat.file_transfer_account(p_actor));
        END IF;
        SELECT * INTO o FROM chat.file_transfer_storage WHERE bucket_id=p_bucket_id AND object_name=p_object_name;
    END IF;
    -- Reuse the existing per-blob GC fence; retention locks only this reference.
    IF o.blob_id IS NOT NULL THEN PERFORM chat.file_blob_take(o.blob_id); END IF;
    SELECT * INTO o FROM chat.file_transfer_storage WHERE id=o.id FOR SHARE;
    PERFORM 1 FROM chat.file_transfer_storage_refs WHERE storage_id=o.id AND chat_id=g FOR UPDATE;
    IF EXISTS(SELECT 1 FROM chat.file_transfer_storage_refs WHERE storage_id=o.id AND chat_id=g AND expired_at IS NOT NULL) THEN
        RETURN jsonb_build_object('status','expired');
    END IF;
    IF o.state<>'ready' OR o.size_bytes IS NULL THEN RAISE EXCEPTION 'Verified file size is unavailable' USING HINT='file_transfer_unavailable'; END IF;
    IF g IS NOT NULL THEN
        INSERT INTO chat.file_transfer_storage_refs(storage_id,chat_id,account_id)
        VALUES(o.id,g,chat.file_transfer_account(p_actor)) ON CONFLICT DO NOTHING;
    END IF;
    v:=chat.file_transfer_reserve(p_id,'download',p_account,g,greatest(1,o.size_bytes),'object:'||o.id::text);
    IF v.expires_at<=now() OR v.state='settled' THEN
        RAISE EXCEPTION 'Download authorization expired; use a new request identifier' USING HINT='file_transfer_expired';
    END IF;
    -- An approved fresh server request is activity; retries and provider logs are not.
    IF v.state='reserved' THEN
        UPDATE chat.file_transfer_storage_refs SET last_download_at=now() WHERE storage_id=o.id AND chat_id=g AND expired_at IS NULL;
    END IF;
    UPDATE chat.file_transfer_reservations SET state='issued' WHERE id=v.id;
    RETURN jsonb_build_object('status','ready','size_bytes',o.size_bytes,'storage_id',o.id,'download_id',v.id,'signed_at',v.created_at,'expires_at',v.expires_at);
END $function$;
ALTER FUNCTION chat.file_transfer_issue_download(uuid,text,text,text,text,text,bigint) OWNER TO postgres;
REVOKE ALL ON FUNCTION chat.file_transfer_issue_download(uuid,text,text,text,text,text,bigint) FROM PUBLIC,anon,authenticated,service_role;

-- The member's download: authorization and the answers that sign nothing, then the step above, as the signed-in account.
CREATE OR REPLACE FUNCTION chat.file_transfer_download_as_pending_base(p_ref jsonb, p_as text, p_id uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE actor text:=chat.workspace_actor_for(p_as); r jsonb; issued jsonb; message text:=p_ref->>'message_id';
BEGIN
    PERFORM pg_advisory_xact_lock(hashtextextended('gugu:file-download:'||p_id::text,0));
    r:=chat.file_resolve_as(p_ref,actor);
    IF r->>'status'<>'ready' THEN RETURN r; END IF;
    IF r->>'source'='local' THEN RETURN r||jsonb_build_object('status','pending'); END IF;
    -- A text document has no object to sign: its text is answered by the file service (the edge reads it).
    IF (r->>'live_document')::boolean IS TRUE THEN RETURN r||jsonb_build_object('status','live-document'); END IF;
    issued:=chat.file_transfer_issue_download(p_id,auth.uid()::text,actor,chat.file_transfer_group(r->>'chat_id'),
        r->>'bucket_id',r->>'object_name',(r->>'size_bytes')::bigint);
    IF issued->>'status'='expired' THEN RETURN r||issued; END IF;
    RETURN r||jsonb_build_object('status','ready','message_id',COALESCE(r->>'message_id',message))||issued;
END $function$;
ALTER FUNCTION chat.file_transfer_download_as_pending_base(jsonb,text,uuid) OWNER TO postgres;
REVOKE ALL ON FUNCTION chat.file_transfer_download_as_pending_base(jsonb,text,uuid) FROM PUBLIC,anon,authenticated,service_role;

-- A server's download for an account. The object is one this installation stores: tracked and not gone, or a stored blob
-- (tracked here on first use, as a member's first download tracks it); a declaration without bytes ('pending') is none.
CREATE FUNCTION chat.file_transfer_download_for(p_account text, p_bucket_id text, p_object_name text, p_id uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE issued jsonb; o chat.file_transfer_storage%ROWTYPE; content_type text;
BEGIN
    IF p_account IS NULL OR p_bucket_id IS NULL OR p_object_name IS NULL OR p_id IS NULL THEN
        RAISE EXCEPTION 'An account, a stored object and a request identifier are required' USING HINT='file_transfer_invalid';
    END IF;
    -- The account as attachments_principal admits it: present, not deleted, not banned.
    IF NOT EXISTS(SELECT 1 FROM auth.users u WHERE u.id::text=p_account AND u.deleted_at IS NULL
        AND (u.banned_until IS NULL OR u.banned_until<=now())) THEN
        RAISE EXCEPTION 'The account cannot download files' USING HINT='file_transfer_denied';
    END IF;
    PERFORM pg_advisory_xact_lock(hashtextextended('gugu:file-download:'||p_id::text,0));
    SELECT * INTO o FROM chat.file_transfer_storage s WHERE s.bucket_id=p_bucket_id AND s.object_name=p_object_name;
    IF p_bucket_id='pending' OR (CASE WHEN o.id IS NOT NULL THEN o.state='gone'
        ELSE NOT EXISTS(SELECT 1 FROM chat.file_blobs b WHERE b.bucket_id=p_bucket_id AND b.object_name=p_object_name) END) THEN
        RAISE EXCEPTION 'No stored object %/%',p_bucket_id,p_object_name USING HINT='file_transfer_not_found';
    END IF;
    issued:=chat.file_transfer_issue_download(p_id,p_account,p_account,NULL,p_bucket_id,p_object_name,NULL);
    -- Held now (the step above took the object's fences): an object whose every conversation copy expired has no bytes to
    -- promise. Raised, so the download just booked is rolled back with the call.
    SELECT * INTO o FROM chat.file_transfer_storage WHERE id=(issued->>'storage_id')::uuid;
    IF EXISTS(SELECT 1 FROM chat.file_transfer_storage_refs WHERE storage_id=o.id)
       AND NOT EXISTS(SELECT 1 FROM chat.file_transfer_storage_refs WHERE storage_id=o.id AND expired_at IS NULL) THEN
        RAISE EXCEPTION 'The stored object has expired' USING HINT='file_transfer_expired';
    END IF;
    SELECT b.content_type INTO content_type FROM chat.file_blobs b WHERE b.id=o.blob_id;
    RETURN issued||jsonb_build_object('bucket_id',o.bucket_id,'object_name',o.object_name,'content_type',content_type);
END $function$;
ALTER FUNCTION chat.file_transfer_download_for(text,text,text,uuid) OWNER TO postgres;
REVOKE ALL ON FUNCTION chat.file_transfer_download_for(text,text,text,uuid) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION chat.file_transfer_download_for(text,text,text,uuid) TO service_role;
