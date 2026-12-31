-- Optional durable group storage. Do not index a device-only publication as a
-- durable copy. Never enroll a personal folder or create a post-departure grant.
-- Rollback: ops/rollback-managed-group-files.sql
SET LOCAL lock_timeout='5s';
SET LOCAL search_path=pg_catalog;

-- The installation may require storage for explicitly identified source groups.
-- Default, including installations without an extension, keeps the sender's choice.
CREATE FUNCTION managed_runtime.requires_storage(p_chat text)
RETURNS boolean LANGUAGE sql STABLE SET search_path='' AS $$ SELECT false $$;

CREATE FUNCTION managed_runtime.storage_required_here(p_chat text)
RETURNS boolean LANGUAGE plpgsql STABLE SET search_path='' AS $$
DECLARE root text; required boolean;
BEGIN
    SELECT c.id INTO root FROM chat.chats c WHERE c.id=chat.file_transfer_group(p_chat) AND c.kind='group';
    IF NOT FOUND THEN RETURN false; END IF;
    required:=managed_runtime.requires_storage(root);
    IF required IS NULL THEN RAISE EXCEPTION 'managed_storage_unavailable' USING ERRCODE='55000'; END IF;
    RETURN required;
END $$;

-- The session is checked again on settlement. A cached policy read or a valid
-- staging key from before disablement cannot reopen the former account.
CREATE FUNCTION managed_runtime.file_caller()
RETURNS uuid LANGUAGE plpgsql STABLE SET search_path='' AS $$
DECLARE caller uuid:=auth.uid();
BEGIN
    IF caller IS NULL OR managed_runtime.hide_account(caller::text)
       OR identity.account_session_is_valid(caller,auth.jwt()->>'session_id') IS NOT TRUE
       OR hooks.principal_session_valid() IS NOT TRUE OR identity.user_is_live(caller::text) IS NOT TRUE THEN
        RAISE EXCEPTION 'managed_file_access_denied' USING ERRCODE='42501';
    END IF;
    RETURN caller;
END $$;

-- Both the folder and composer read the same source-room decision. No access
-- to a workspace means no visibility into the room's storage policy either.
CREATE FUNCTION chat.file_storage_required(p_chat text,p_as text DEFAULT NULL)
RETURNS boolean LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path='' AS $$
DECLARE caller uuid:=managed_runtime.file_caller(); actor text:=coalesce(p_as,caller::text);
BEGIN
    IF chat.is_acting_as(actor) IS NOT TRUE THEN
        RAISE EXCEPTION 'managed_file_access_denied' USING ERRCODE='42501';
    END IF;
    PERFORM chat.workspace_require_room_member(p_chat,actor);
    RETURN managed_runtime.storage_required_here(p_chat);
END $$;

-- A trusted offboarding transaction counts these rows before the room departure.
-- The device owner can differ from the original author of a replaced revision.
-- These are current, already published folder items only, never private paths.
CREATE FUNCTION managed_runtime.pending_group_files(p_owner uuid)
RETURNS TABLE(item_id uuid,chat_id text,filename text,device_id text,size_bytes bigint,sha256 text,updated_at timestamptz)
LANGUAGE sql STABLE SET search_path='' AS $$
    SELECT w.id,w.chat_id,w.filename,d.device_id,w.size_bytes,w.sha256,w.updated_at
      FROM identity.gugu_devices d
      JOIN chat.workspace_items w ON w.host_device_id=d.device_id
      JOIN chat.chats c ON c.id=w.chat_id AND c.kind='group'
      JOIN chat.active_members m ON m.chat_id=w.chat_id AND m.user_id=p_owner::text
     WHERE d.user_id=p_owner AND w.kind='file' AND w.blob_id IS NULL AND w.sha256 IS NOT NULL
$$;

CREATE FUNCTION chat.my_device_group_files(p_after uuid DEFAULT NULL,p_limit integer DEFAULT 100)
RETURNS TABLE(item_id uuid,chat_id text,filename text,device_id text,size_bytes bigint,sha256 text,updated_at timestamptz)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path='' AS $$
DECLARE caller uuid:=managed_runtime.file_caller();
BEGIN
    IF p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 100 THEN
        RAISE EXCEPTION 'managed_invalid_page_size' USING ERRCODE='22023';
    END IF;
    RETURN QUERY SELECT f.* FROM managed_runtime.pending_group_files(caller) f
      WHERE (p_after IS NULL OR f.item_id>p_after) AND managed_runtime.storage_required_here(f.chat_id)
      ORDER BY f.item_id LIMIT p_limit;
END $$;

-- A new device publication and a new local revision must both go through
-- normal upload, quota admission and settlement. Renaming or moving a folder
-- entry inside the same group is not a new device revision.
CREATE FUNCTION managed_runtime.guard_device_publication() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
BEGIN
    IF TG_OP='UPDATE' AND
       (OLD.host_device_id,OLD.host_project_id,OLD.host_root,OLD.relative_path,OLD.sha256,OLD.size_bytes,OLD.chat_id)
       IS NOT DISTINCT FROM
       (NEW.host_device_id,NEW.host_project_id,NEW.host_root,NEW.relative_path,NEW.sha256,NEW.size_bytes,NEW.chat_id)
    THEN RETURN NEW; END IF;
    IF managed_runtime.storage_required_here(NEW.chat_id) THEN
        RAISE EXCEPTION 'managed_storage_required' USING ERRCODE='P0001',HINT='managed_storage_required';
    END IF;
    RETURN NEW;
END $$;

-- Re-sending an earlier local reference (including the same revision) would
-- otherwise skip the folder write. This runs after the caller's message RLS.
CREATE FUNCTION managed_runtime.guard_device_message() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
BEGIN
    IF EXISTS (SELECT 1 FROM chat.workspace_items w
                WHERE w.id=NEW.file_item_id AND w.chat_id=chat.file_transfer_group(NEW.chat_id)
                  AND w.host_device_id IS NOT NULL AND w.blob_id IS NULL)
       AND managed_runtime.storage_required_here(NEW.chat_id) THEN
        RAISE EXCEPTION 'managed_storage_required' USING ERRCODE='P0001',HINT='managed_storage_required';
    END IF;
    RETURN NULL;
END $$;

-- An ordinary read of a legacy local-only file must never dispatch a request
-- to silently upload it for handover. The holder explicitly selects the item.
CREATE FUNCTION managed_runtime.guard_reader_upload() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
BEGIN
    IF EXISTS (SELECT 1 FROM chat.workspace_items w WHERE w.id=NEW.item_id
               AND w.host_device_id IS NOT NULL AND managed_runtime.storage_required_here(w.chat_id)) THEN
        RAISE EXCEPTION 'managed_file_holder_required' USING ERRCODE='42501',HINT='managed_file_holder_required';
    END IF;
    RETURN NEW;
END $$;

-- file_device_upload_settle already owns the item lock and verifies the staging
-- scope, holder, hash and size. The existing marker only narrows this extra
-- check to a settlement, never grants access or permits an arbitrary upload.
CREATE FUNCTION managed_runtime.guard_holder_settle() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE caller uuid;
BEGIN
    IF current_setting('chat.file_device_uploading',true) IS DISTINCT FROM OLD.id::text
       OR NOT managed_runtime.storage_required_here(OLD.chat_id) THEN RETURN NEW; END IF;
    caller:=managed_runtime.file_caller();
    -- A concurrent suspension is either visible now or must wait for this
    -- commit. Never wait for an account lock while holding the folder item.
    PERFORM 1 FROM auth.users a JOIN identity.gugu_devices d ON d.user_id=a.id
      WHERE a.id=caller AND d.device_id=OLD.host_device_id AND a.deleted_at IS NULL
        AND (a.banned_until IS NULL OR a.banned_until<=now()) FOR SHARE OF a NOWAIT;
    IF NOT FOUND OR NOT chat.is_chat_member(OLD.chat_id,caller::text) THEN
        RAISE EXCEPTION 'managed_file_access_denied' USING ERRCODE='42501';
    END IF;
    RETURN NEW;
END $$;

REVOKE ALL ON FUNCTION managed_runtime.requires_storage(text),managed_runtime.storage_required_here(text),
    managed_runtime.file_caller(),managed_runtime.pending_group_files(uuid),
    managed_runtime.guard_device_publication(),managed_runtime.guard_device_message(),
    managed_runtime.guard_reader_upload(),managed_runtime.guard_holder_settle(),
    chat.file_storage_required(text,text),chat.my_device_group_files(uuid,integer)
FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION chat.file_storage_required(text,text),chat.my_device_group_files(uuid,integer) TO authenticated;

CREATE TRIGGER managed_device_publication BEFORE INSERT OR UPDATE OF host_device_id,host_project_id,
    host_root,relative_path,sha256,size_bytes,chat_id ON chat.workspace_items
    FOR EACH ROW WHEN (NEW.host_device_id IS NOT NULL)
    EXECUTE FUNCTION managed_runtime.guard_device_publication();
CREATE TRIGGER managed_holder_settle BEFORE UPDATE OF blob_id ON chat.workspace_items
    FOR EACH ROW WHEN (OLD.host_device_id IS NOT NULL AND NEW.host_device_id IS NULL AND NEW.blob_id IS NOT NULL)
    EXECUTE FUNCTION managed_runtime.guard_holder_settle();
CREATE TRIGGER managed_device_message AFTER INSERT ON chat.messages
    FOR EACH ROW WHEN (NEW.file_item_id IS NOT NULL AND NEW.file_blob_id IS NULL AND NOT NEW.is_whisper)
    EXECUTE FUNCTION managed_runtime.guard_device_message();
CREATE TRIGGER managed_reader_upload BEFORE INSERT ON chat.file_upload_requests
    FOR EACH ROW EXECUTE FUNCTION managed_runtime.guard_reader_upload();
NOTIFY pgrst,'reload schema';
