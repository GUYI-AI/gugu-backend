-- Puts chat.file_resolve_preview_base back to looking the declaration up for a newer folder row. A read by item_id
-- that overlaps the arrival of the bytes answers 'gone' again.
BEGIN;
SET LOCAL lock_timeout = '5s';
SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('gugu:foundation-install:v1', 0));
DO $order$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM gugu_install.releases WHERE version = '20261225080000_resolve_reads_one_snapshot')
       OR EXISTS (SELECT 1 FROM gugu_install.releases WHERE version <> 'foundation-v1' AND version > '20261225080000_resolve_reads_one_snapshot') THEN
        RAISE EXCEPTION '20261225080000_resolve_reads_one_snapshot rollback requires its release and no later release';
    END IF;
END $order$;

CREATE OR REPLACE FUNCTION chat.file_resolve_preview_base(p_ref jsonb, p_as text) RETURNS jsonb
    LANGUAGE plpgsql STABLE SECURITY DEFINER
    SET search_path TO ''
    AS $$
DECLARE actor text:=chat.workspace_actor_for(p_as); item chat.workspace_items%ROWTYPE; m chat.messages%ROWTYPE;
    blob uuid; b chat.file_blobs%ROWTYPE; pending jsonb; result jsonb;
BEGIN
    -- The predecessor checks the reference first (its shape, the reader's access) and answers every file that exists.
    -- A declared file has no object yet, so it answers 'gone'; only then is the declaration looked up.
    result:=chat.file_resolve_as_pending_base(p_ref,p_as);
    IF result->>'status' IS DISTINCT FROM 'gone' THEN RETURN result; END IF;
    -- The same doors the resolver reads through: a message its reader can read, an item of a room its reader is in.
    IF p_ref ? 'message_id' THEN
        IF chat.can_read_message(p_ref->>'message_id',actor) THEN
            SELECT * INTO m FROM chat.messages WHERE id=p_ref->>'message_id' AND retracted_at IS NULL;
            IF m.file_item_id IS NOT NULL THEN SELECT * INTO item FROM chat.workspace_items WHERE id=m.file_item_id; END IF;
            blob:=COALESCE(m.file_blob_id,item.blob_id);
        END IF;
    ELSIF p_ref ? 'item_id' THEN
        BEGIN item:=chat.workspace_item_for(p_ref->>'item_id',actor,false);
        EXCEPTION WHEN raise_exception THEN item.id:=NULL; END;
        blob:=item.blob_id;
    END IF;
    SELECT * INTO b FROM chat.file_blobs WHERE id=blob AND bucket_id='pending';
    IF NOT FOUND THEN RETURN result; END IF;
    pending:=chat.file_pending_state(b.bucket_id,b.object_name);
    -- No object to name: the file is its declaration until the bytes arrive.
    RETURN pending||jsonb_build_object('source','managed-object','item_id',item.id,'version',CASE WHEN item.id IS NOT NULL THEN 1 END,
        'chat_id',COALESCE(item.chat_id,m.chat_id),'file_name',item.filename,'message_id',m.id);
END $$;
REVOKE ALL ON FUNCTION chat.file_resolve_preview_base(jsonb,text) FROM PUBLIC, anon, authenticated, service_role;

DELETE FROM gugu_install.releases WHERE version = '20261225080000_resolve_reads_one_snapshot';
COMMIT;
