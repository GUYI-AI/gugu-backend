-- A read of a file by item_id that overlapped the arrival of its bytes answered 'gone', which clients show as a
-- deleted file (a sender's own picture, a moment after sending). chat.file_resolve_preview_base looks the pending
-- declaration up as the read began (it is STABLE), but took the folder row from chat.workspace_item_for, which is
-- VOLATILE and so sees the row as of now: already pointing at the stored blob, which the lookup does not find.
-- The row is now read in the same snapshot, as the message_id branch already does; the answer is pending, then ready.
-- Rollback: ops/rollback-resolve-reads-one-snapshot.sql
SET LOCAL lock_timeout = '5s';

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
        -- @@@one-snapshot - workspace_item_for is VOLATILE: its row is as of now, which may be after this read
        -- began. Take the row again as this read sees it, so the declaration is looked up in the same moment.
        SELECT * INTO item FROM chat.workspace_items WHERE id=item.id;
        blob:=item.blob_id;
    END IF;
    SELECT * INTO b FROM chat.file_blobs WHERE id=blob AND bucket_id='pending';
    IF NOT FOUND THEN RETURN result; END IF;
    pending:=chat.file_pending_state(b.bucket_id,b.object_name);
    -- No object to name: the file is its declaration until the bytes arrive.
    RETURN pending||jsonb_build_object('source','managed-object','item_id',item.id,'version',CASE WHEN item.id IS NOT NULL THEN 1 END,
        'chat_id',COALESCE(item.chat_id,m.chat_id),'file_name',item.filename,'message_id',m.id);
END $$;

-- Replacing a function runs the API-close guard, so its grants are stated again.
REVOKE ALL ON FUNCTION chat.file_resolve_preview_base(jsonb,text) FROM PUBLIC, anon, authenticated, service_role;
