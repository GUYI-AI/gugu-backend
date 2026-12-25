-- What a removed agent set up ends with it: its app bindings and scheduled tasks are deleted, and each webhook it
-- made gets a new token and is turned off (a group manager can turn it on again). Friend messages and files are sent,
-- and a model selection is taken, for present agents only. An account ends by being deleted, not by archive_user.
-- Removing a computer and receiving a webhook message take their locks in the same order.
-- Only functions change: no table is locked, and a call already running finishes on the earlier body.
--
-- Rollback: ops/rollback-identity-removal-ends-access.sql
SET LOCAL lock_timeout = '5s';

CREATE OR REPLACE FUNCTION identity.archive_user(p_user_id text, p_remove_social_identity boolean DEFAULT true)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE target identity.users%ROWTYPE; caller text := auth.uid()::text; dms text[];
BEGIN
  IF caller IS NULL THEN RAISE EXCEPTION 'Not authenticated' USING ERRCODE = '42501'; END IF;
  IF p_remove_social_identity IS NULL THEN
    RAISE EXCEPTION 'remove_social_identity must be a boolean' USING ERRCODE = '22023';
  END IF;
  IF p_remove_social_identity AND EXISTS (SELECT 1 FROM identity.users u WHERE u.id = p_user_id
    AND u.type = 'agent' AND u.owner_user_id = caller AND u.removed_at IS NULL) THEN
    -- @@@webhooks-first - a post and webhook management hold a webhook row while they wait for its line.
    PERFORM 1 FROM chat.group_webhooks w WHERE w.created_by = p_user_id AND w.deleted_at IS NULL ORDER BY w.id FOR UPDATE;
    -- Same first lock as set_agent_session_archival: the identity's liveness row, then chats, then lines.
    PERFORM 1 FROM identity.member_liveness WHERE user_id = p_user_id FOR NO KEY UPDATE;
    SELECT array_agg(c.id ORDER BY c.id) INTO dms FROM chat.chats c
      WHERE c.kind = 'dm' AND EXISTS (SELECT 1 FROM chat.live_identity_members a WHERE a.chat_id = c.id AND a.user_id = p_user_id);
    PERFORM chat.lock_lines(dms); -- @@@line-first: the line before the chats row (gugu-dev#2284)
    PERFORM 1 FROM chat.chats c WHERE c.id = ANY(dms) ORDER BY c.id FOR UPDATE;
    -- Removing the identity changes who is an active member of every line it is in.
    PERFORM chat.lock_lines(ARRAY(SELECT a.chat_id FROM chat.live_identity_members a WHERE a.user_id = p_user_id));
  END IF;
  SELECT * INTO target FROM identity.users u
    WHERE u.id = p_user_id AND (u.id = caller OR (u.type = 'agent' AND u.owner_user_id = caller))
    FOR NO KEY UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Identity is not owned by current user' USING ERRCODE = '42501'; END IF;
  IF p_remove_social_identity AND target.type = 'human' THEN
    RAISE EXCEPTION 'account_removal_refused: delete the account instead' USING ERRCODE = '22023';
  END IF;
  IF target.removed_at IS NOT NULL AND NOT p_remove_social_identity THEN
    RAISE EXCEPTION 'identity_removed: restoring requires a new identity' USING ERRCODE = '55000';
  END IF;
  IF target.removed_at IS NULL AND NOT identity.user_is_live(caller) THEN
    RAISE EXCEPTION 'Identity is not active' USING ERRCODE = '42501';
  END IF;
  IF p_remove_social_identity AND target.removed_at IS NULL THEN
    IF target.type = 'agent' THEN
      UPDATE chat.chat_members m SET conversation_deleted_at = clock_timestamp()
        FROM chat.live_identity_members peer
        WHERE peer.chat_id = ANY(dms) AND peer.user_id <> target.id AND peer.conversation_deleted_at IS NULL
          AND m.chat_id = peer.chat_id AND m.user_id = peer.user_id;
    END IF;
    UPDATE identity.users SET removed_at = clock_timestamp() WHERE id = target.id
      RETURNING * INTO target;
    -- What was handed to the identity ends with it. A group manager can turn a webhook on again, with its new token.
    DELETE FROM identity.app_agent_bindings b WHERE b.agent_user_id = target.id;
    DELETE FROM identity.agent_scheduled_tasks t WHERE t.agent_user_id = target.id;
    UPDATE chat.group_webhooks w
       SET token = chat_private.new_group_webhook_token(), token_rotated_at = now(),
           disabled_at = COALESCE(w.disabled_at, now()), updated_at = now()
     WHERE w.created_by = target.id AND w.deleted_at IS NULL;
  END IF;
  -- false leaves social state alone; the host keeps its existing revisioned
  -- set_agent_session_archival/offline-interval path. No membership DML here.
  RETURN jsonb_build_object('user_id', target.id, 'removed_at', target.removed_at,
    'remove_social_identity', p_remove_social_identity);
END;
$function$
;
REVOKE ALL ON FUNCTION identity.archive_user(p_user_id text, p_remove_social_identity boolean) FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION identity.archive_user(p_user_id text, p_remove_social_identity boolean) TO authenticated;

CREATE OR REPLACE FUNCTION chat.send_friend_message_as_owner(p_agent_user_id text, p_friend_user_id text, p_content text, p_request_id text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
    v_owner TEXT := (SELECT auth.uid()::text);
    v_name TEXT;
    v_chat TEXT;
    v_id TEXT;
    v_existing chat.messages%ROWTYPE;
    v_source chat.message_agent_sends%ROWTYPE;
BEGIN
    IF v_owner IS NULL OR NOT EXISTS (SELECT 1 FROM identity.users WHERE id = v_owner AND type = 'human') THEN
        RAISE EXCEPTION 'Authenticated human owner is required' USING ERRCODE = '42501';
    END IF;
    IF NULLIF(btrim(p_content), '') IS NULL OR NULLIF(btrim(p_request_id), '') IS NULL OR length(p_request_id) > 128 THEN
        RAISE EXCEPTION 'Message text and a request_id of at most 128 characters are required' USING ERRCODE = '22023';
    END IF;
    SELECT u.display_name INTO v_name FROM identity.users u
        WHERE u.id = p_agent_user_id AND u.type = 'agent' AND u.owner_user_id = v_owner AND u.removed_at IS NULL FOR SHARE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'Agent is not owned by this account' USING ERRCODE = '42501';
    END IF;
    PERFORM 1 FROM identity.users WHERE id = p_friend_user_id AND type = 'human' AND id <> v_owner FOR SHARE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'Selected person is not an owner friend' USING ERRCODE = '42501';
    END IF;
    PERFORM 1 FROM identity.active_friendships WHERE user_a_id = LEAST(v_owner, p_friend_user_id)
        AND user_b_id = GREATEST(v_owner, p_friend_user_id) FOR SHARE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'Selected person is not an owner friend' USING ERRCODE = '42501';
    END IF;

    -- Files go through send_friend_file_as_owner (the attachments function); this sends text only.

    -- Serialize the request before opening a DM: opening a new DM can already
    -- lock the owner's revision row, so taking this lock afterward could invert
    -- the order against a replay targeting a different DM.
    PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('agent-owner-send:' || p_agent_user_id || ':' || p_request_id, 0));
    v_chat := chat.open_dm(p_friend_user_id);
    SELECT * INTO v_source FROM chat.message_agent_sends
        WHERE agent_user_id = p_agent_user_id AND request_id = p_request_id;
    IF FOUND THEN
        v_id := v_source.message_id;
        SELECT * INTO STRICT v_existing FROM chat.messages WHERE id = v_id;
        IF v_existing.chat_id IS DISTINCT FROM v_chat OR v_existing.sender_user_id IS DISTINCT FROM v_owner
           OR v_existing.content IS DISTINCT FROM p_content OR v_existing.content_type IS DISTINCT FROM 'text'
           OR v_source.agent_user_id IS DISTINCT FROM p_agent_user_id OR v_source.owner_user_id IS DISTINCT FROM v_owner THEN
            RAISE EXCEPTION 'Idempotency conflict: request_id was already used for a different send' USING ERRCODE = '23505';
        END IF;
    ELSE
        v_id := pg_catalog.gen_random_uuid()::text;
        SET CONSTRAINTS chat.message_agent_sends_message_id_fkey DEFERRED;
        INSERT INTO chat.message_agent_sends(message_id, owner_user_id, agent_user_id, request_id, agent_name)
            VALUES (v_id, v_owner, p_agent_user_id, p_request_id, v_name);
        INSERT INTO chat.messages(id, chat_id, sender_user_id, to_user_ids, content, content_type, client_message_id)
            VALUES (v_id, v_chat, v_owner, ARRAY[p_friend_user_id], p_content, 'text', v_id);
    END IF;
    RETURN jsonb_build_object('chat_id', v_chat, 'message_id', v_id, 'sender_user_id', v_owner, 'sent_by_agent', true);
END;
$function$
;
REVOKE ALL ON FUNCTION chat.send_friend_message_as_owner(p_agent_user_id text, p_friend_user_id text, p_content text, p_request_id text) FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION chat.send_friend_message_as_owner(p_agent_user_id text, p_friend_user_id text, p_content text, p_request_id text) TO authenticated;

CREATE OR REPLACE FUNCTION chat.send_friend_file_as_owner(p_agent_user_id text, p_friend_user_id text, p_staging_key text, p_file_name text, p_request_id text, p_caption text DEFAULT NULL::text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
    v_owner TEXT := (SELECT auth.uid()::text);
    v_name TEXT;
    v_chat TEXT;
    v_id TEXT;
    v_source chat.message_agent_sends%ROWTYPE;
    v_existing chat.messages%ROWTYPE;
    v_placed RECORD;
BEGIN
    -- #359: quota admission before any file row lock.
    PERFORM pg_catalog.pg_advisory_xact_lock(
        pg_catalog.hashtextextended('gugu:file-transfer:quota',0));
    IF v_owner IS NULL OR NOT EXISTS (SELECT 1 FROM identity.users WHERE id = v_owner AND type = 'human') THEN
        RAISE EXCEPTION 'Authenticated human owner is required' USING ERRCODE = '42501';
    END IF;
    IF NULLIF(btrim(p_request_id), '') IS NULL OR length(p_request_id) > 128 THEN
        RAISE EXCEPTION 'A request_id of at most 128 characters is required' USING ERRCODE = '22023';
    END IF;
    SELECT u.display_name INTO v_name FROM identity.users u
        WHERE u.id = p_agent_user_id AND u.type = 'agent' AND u.owner_user_id = v_owner AND u.removed_at IS NULL FOR SHARE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'Agent is not owned by this account' USING ERRCODE = '42501';
    END IF;
    PERFORM 1 FROM identity.users WHERE id = p_friend_user_id AND type = 'human' AND id <> v_owner FOR SHARE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'Selected person is not an owner friend' USING ERRCODE = '42501';
    END IF;
    PERFORM 1 FROM identity.active_friendships WHERE user_a_id = LEAST(v_owner, p_friend_user_id)
        AND user_b_id = GREATEST(v_owner, p_friend_user_id) FOR SHARE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'Selected person is not an owner friend' USING ERRCODE = '42501';
    END IF;
    -- 同 send_friend_message_as_owner:先按请求串行,再开私聊(开私聊可能先锁主人的修订行)。
    PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('agent-owner-send:' || p_agent_user_id || ':' || p_request_id, 0));
    v_chat := chat.open_dm(p_friend_user_id);
    SELECT * INTO v_source FROM chat.message_agent_sends WHERE agent_user_id = p_agent_user_id AND request_id = p_request_id;
    IF FOUND THEN
        v_id := v_source.message_id;
        SELECT * INTO STRICT v_existing FROM chat.messages WHERE id = v_id;
        IF v_existing.chat_id IS DISTINCT FROM v_chat OR v_existing.sender_user_id IS DISTINCT FROM v_owner
           OR v_existing.content_type IS DISTINCT FROM 'attachment' OR v_source.owner_user_id IS DISTINCT FROM v_owner
           OR NOT EXISTS (SELECT 1 FROM chat.file_blob_uploads u WHERE u.staging_key = p_staging_key AND u.message_id = v_id)
           OR chat.attachment_caption_of(v_existing.content) IS DISTINCT FROM chat.attachment_caption_suffix(p_caption) THEN
            RAISE EXCEPTION 'Idempotency conflict: request_id was already used for a different send' USING ERRCODE = '23505';
        END IF;
    ELSE
        v_id := pg_catalog.gen_random_uuid()::text;
        SELECT * INTO v_placed FROM chat.attachment_place(p_staging_key, v_chat, v_owner, p_file_name, v_id, false);
        SET CONSTRAINTS chat.message_agent_sends_message_id_fkey DEFERRED;
        INSERT INTO chat.message_agent_sends(message_id, owner_user_id, agent_user_id, request_id, agent_name)
            VALUES (v_id, v_owner, p_agent_user_id, p_request_id, v_name);
        INSERT INTO chat.messages(id, chat_id, sender_user_id, to_user_ids, content, content_type, client_message_id, file_item_id, file_version)
            VALUES (v_id, v_chat, v_owner, ARRAY[p_friend_user_id], v_placed.envelope || chat.attachment_caption_suffix(p_caption), 'attachment', v_id,
                    v_placed.item_id, v_placed.item_version);
    END IF;
    RETURN jsonb_build_object('chat_id', v_chat, 'message_id', v_id, 'sender_user_id', v_owner, 'sent_by_agent', true);
END;
$function$
;
REVOKE ALL ON FUNCTION chat.send_friend_file_as_owner(p_agent_user_id text, p_friend_user_id text, p_staging_key text, p_file_name text, p_request_id text, p_caption text) FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION chat.send_friend_file_as_owner(p_agent_user_id text, p_friend_user_id text, p_staging_key text, p_file_name text, p_request_id text, p_caption text) TO authenticated;

CREATE OR REPLACE FUNCTION identity.set_agent_model_selection(p_agent_user_id text, p_selection jsonb)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'identity', 'public', 'pg_catalog'
AS $function$
DECLARE
    v_agent     identity.users;
    v_selection JSONB;
    v_command   UUID;
BEGIN
    v_selection := identity.validate_agent_model_selection(p_selection);

    SELECT * INTO v_agent
    FROM identity.users
    WHERE id = p_agent_user_id
      AND type = 'agent'
      AND owner_user_id = (SELECT auth.uid()::text)
      AND removed_at IS NULL;

    IF v_agent.id IS NULL THEN
        RAISE EXCEPTION 'Agent model selection is not writable by current user';
    END IF;
    IF v_agent.device_id IS NULL THEN
        RAISE EXCEPTION 'Agent % is not bound to a device; nothing can apply a model selection', p_agent_user_id;
    END IF;

    INSERT INTO identity.agent_model_selections (agent_user_id, owner_user_id, desired, updated_at)
    VALUES (v_agent.id, v_agent.owner_user_id, v_selection, now())
    ON CONFLICT (agent_user_id) DO UPDATE
        SET desired = EXCLUDED.desired,
            owner_user_id = EXCLUDED.owner_user_id,
            apply_error = NULL,
            updated_at = now();

    INSERT INTO identity.gugu_device_commands (user_id, device_id, type, payload)
    VALUES (
        v_agent.owner_user_id::uuid,
        v_agent.device_id,
        'agent.set_model',
        jsonb_build_object('agent_user_id', v_agent.id, 'selection', v_selection)
    )
    RETURNING id INTO v_command;

    RETURN v_command;
END;
$function$
;
REVOKE ALL ON FUNCTION identity.set_agent_model_selection(p_agent_user_id text, p_selection jsonb) FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION identity.set_agent_model_selection(p_agent_user_id text, p_selection jsonb) TO authenticated;

CREATE OR REPLACE FUNCTION identity.remove_device(p_device_id text, p_cascade boolean DEFAULT false) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'identity', 'chat', 'public', 'pg_catalog'
    AS $$
DECLARE
    v_me UUID := auth.uid();
    v_device identity.gugu_devices%ROWTYPE;
    v_agent_ids TEXT[];
    v_agent_id TEXT;
BEGIN
    IF v_me IS NULL THEN
        RAISE EXCEPTION 'Not authenticated';
    END IF;

    IF NULLIF(p_device_id, '') IS NULL THEN
        RAISE EXCEPTION 'Device is required';
    END IF;

    -- @@@webhooks-first - an incoming webhook message holds its webhook's row and then writes to the computer. A cascade
    -- takes its agents' webhook rows before the computer, in the same order.
    IF p_cascade IS NOT FALSE THEN
        PERFORM 1 FROM chat.group_webhooks w WHERE w.deleted_at IS NULL AND w.created_by IN (
            SELECT u.id FROM identity.users u WHERE u.device_id = p_device_id AND u.type = 'agent'
              AND u.owner_user_id = v_me::text AND u.removed_at IS NULL) ORDER BY w.id FOR UPDATE;
    END IF;

    SELECT * INTO v_device
      FROM identity.gugu_devices
     WHERE device_id = p_device_id
       AND user_id = v_me
       FOR UPDATE;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Device is not owned by current user';
    END IF;

    SELECT coalesce(array_agg(id ORDER BY id), ARRAY[]::TEXT[])
      INTO v_agent_ids
      FROM identity.users
     WHERE device_id = p_device_id
       AND type = 'agent'
       AND owner_user_id = v_me::text AND removed_at IS NULL;

    IF coalesce(array_length(v_agent_ids, 1), 0) > 0 AND NOT p_cascade THEN
        -- 客户端按 DEVICE_HAS_AGENTS 前缀识别「拦」态（列出 agent 走 UI 查询，不在错误里塞明细）。
        RAISE EXCEPTION 'DEVICE_HAS_AGENTS: % agent(s) bound to this device', array_length(v_agent_ids, 1);
    END IF;

    FOREACH v_agent_id IN ARRAY v_agent_ids LOOP
        PERFORM identity.remove_owned_agent(v_agent_id);
    END LOOP;


    PERFORM set_config('identity.device_removal_device_id', p_device_id, true);
    UPDATE identity.users SET device_id = NULL
      WHERE device_id = p_device_id AND type = 'agent'
        AND owner_user_id = v_me::text AND removed_at IS NOT NULL;
    PERFORM set_config('identity.device_removal_device_id', '', true);

    IF EXISTS (SELECT 1 FROM identity.users WHERE device_id = p_device_id) THEN
        RAISE EXCEPTION 'DEVICE_HAS_REFERENCES: device still referenced by users';
    END IF;

    DELETE FROM identity.runtime_instances
     WHERE device_id = p_device_id
       AND owner_user_id = v_me;

    DELETE FROM identity.gugu_devices
     WHERE device_id = p_device_id
       AND user_id = v_me;

    IF v_device.capabilities ->> 'host_kind' = 'server' THEN
        INSERT INTO identity.gugu_device_removals (device_id, user_id, removed_at)
        VALUES (p_device_id, v_me, now())
        ON CONFLICT (device_id, user_id) DO UPDATE SET removed_at = EXCLUDED.removed_at;

        -- 吊销它的登录。绝不吊销发起移除的这一端自己的会话。
        IF v_device.auth_session_id IS NOT NULL
           AND v_device.auth_session_id IS DISTINCT FROM identity.current_jwt_session_id() THEN
            BEGIN
                DELETE FROM auth.sessions
                 WHERE id = v_device.auth_session_id
                   AND user_id = v_me;
            EXCEPTION WHEN insufficient_privilege THEN
                -- 吊销不了也不让移除失败:①③ 仍然生效,server 看到 DEVICE_REMOVED 就自己退出登录。
                RAISE WARNING 'remove_device: cannot revoke auth session % (insufficient privilege)', v_device.auth_session_id;
            END;
        END IF;
    END IF;
END;
$$;

REVOKE ALL ON FUNCTION identity.remove_device(text, boolean) FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION identity.remove_device(text, boolean) TO authenticated;
