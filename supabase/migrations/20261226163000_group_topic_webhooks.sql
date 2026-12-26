-- A webhook belongs to one conversation for its entire lifetime. No fallback to the parent.
-- Replace in place to retain the existing private helper and service-only posting privileges.
CREATE OR REPLACE FUNCTION chat_private.require_group_webhook_manager(p_chat_id text, p_as_user_id text) RETURNS text
    LANGUAGE plpgsql STABLE SECURITY DEFINER
    SET search_path TO ''
    AS $$
BEGIN
    -- Management follows the source group. A topic of a DM or AI chat never qualifies.
    IF EXISTS (
        SELECT 1 FROM chat.chats c
         WHERE c.id = p_chat_id AND c.status = 'active'
           AND (c.kind = 'group' OR (c.kind = 'topic' AND EXISTS (
               SELECT 1 FROM chat.chats s WHERE s.id = c.source_chat_id AND s.kind = 'group' AND s.status = 'active'
           )))
    ) THEN
        RETURN chat.require_group_manager(p_chat_id, p_as_user_id);
    END IF;
    IF p_as_user_id = auth.uid()::text AND chat_private.webhook_dm_agent(p_chat_id, p_as_user_id) IS NOT NULL THEN
        RETURN p_as_user_id;
    END IF;
    RAISE EXCEPTION 'group_manager_required' USING ERRCODE = '42501';
END;
$$;

CREATE OR REPLACE FUNCTION chat.webhook_post(p_token text, p_idempotency_key text, p_content text) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $_$
DECLARE
    v_hook chat.group_webhooks%ROWTYPE;
    v_chat chat.chats%ROWTYPE;
    v_key text := NULLIF(p_idempotency_key, '');
    v_message_id text := gen_random_uuid()::text;
    v_digest bytea;
    v_delivered chat.group_webhook_deliveries%ROWTYPE;
    v_to text[];
    v_hook_count integer; v_group_count integer;
    v_hook_oldest timestamptz; v_group_oldest timestamptz;
    v_wait timestamptz;
BEGIN
    IF p_token IS NULL OR p_token !~ '^ggwh_[A-Za-z0-9]{40}$' THEN
        RETURN jsonb_build_object('ok', false, 'error', 'not_found');
    END IF;
    -- The row lock orders a post after a concurrent disable, rotate or delete of the same webhook, and after another
    -- post of it: two deliveries of one key cannot both miss the other.
    SELECT * INTO v_hook FROM chat.group_webhooks w WHERE w.token = p_token AND w.deleted_at IS NULL FOR UPDATE;
    IF NOT FOUND THEN
        RETURN jsonb_build_object('ok', false, 'error', 'not_found');
    END IF;

    SELECT * INTO v_chat FROM chat.chats c WHERE c.id = v_hook.chat_id;
    IF v_chat.kind = 'dm' AND (chat_private.webhook_dm_agent(v_hook.chat_id, v_hook.created_by)
            IS DISTINCT FROM v_hook.target_user_ids[1] OR cardinality(v_hook.target_user_ids) <> 1) THEN
        RETURN jsonb_build_object('ok', false, 'error', 'group_unavailable');
    END IF;

    IF p_content IS NULL OR p_content ~ '^\s*$' THEN
        RETURN jsonb_build_object('ok', false, 'error', 'invalid_payload');
    END IF;
    IF char_length(p_content) > 4000 THEN RETURN jsonb_build_object('ok', false, 'error', 'too_large'); END IF;
    IF v_key IS NOT NULL AND (char_length(v_key) > 128 OR v_key ~ '[^\x20-\x7e]') THEN
        RETURN jsonb_build_object('ok', false, 'error', 'invalid_payload');
    END IF;

    -- A key this webhook already delivered: answer from the delivery, even if it has since been disabled or rate limited.
    IF v_key IS NOT NULL THEN
        v_digest := sha256(convert_to(p_content, 'UTF8'));
        SELECT * INTO v_delivered FROM chat.group_webhook_deliveries d WHERE d.webhook_id = v_hook.id AND d.idempotency_key = v_key;
        IF FOUND THEN
            IF v_delivered.content_sha256 = v_digest THEN
                RETURN jsonb_build_object('ok', true, 'message_id', v_delivered.message_id);
            END IF;
            RETURN jsonb_build_object('ok', false, 'error', 'idempotency_conflict');
        END IF;
    END IF;

    -- Reject unavailable topics early. The INSERT rechecks under the line lock, after device locks.
    IF v_chat.kind = 'topic' THEN
        IF NOT EXISTS (
            SELECT 1 FROM chat.chats t JOIN chat.chats s ON s.id = t.source_chat_id
             WHERE t.id = v_hook.chat_id AND t.kind = 'topic' AND t.status = 'active'
               AND s.kind = 'group' AND s.status = 'active'
        ) THEN
            RETURN jsonb_build_object('ok', false, 'error', 'group_unavailable');
        END IF;
    ELSIF v_chat.id IS NULL OR v_chat.kind NOT IN ('group', 'dm') OR v_chat.status <> 'active' THEN
        RETURN jsonb_build_object('ok', false, 'error', 'group_unavailable');
    END IF;
    IF v_hook.disabled_at IS NOT NULL THEN RETURN jsonb_build_object('ok', false, 'error', 'disabled'); END IF;

    PERFORM pg_advisory_xact_lock(hashtextextended('chat.group_webhooks.post:' || v_hook.chat_id, 0));

    -- Targets who left since they were set are dropped; if every one of them left, nothing is sent.
    SELECT COALESCE(array_agg(t.id ORDER BY t.ord), '{}') INTO v_to
      FROM unnest(v_hook.target_user_ids) WITH ORDINALITY AS t(id, ord)
     WHERE EXISTS (SELECT 1 FROM chat.active_members am WHERE am.chat_id = v_hook.chat_id AND am.user_id = t.id);
    IF cardinality(v_hook.target_user_ids) > 0 AND cardinality(v_to) = 0 THEN
        RETURN jsonb_build_object('ok', false, 'error', 'targets_left_group');
    END IF;

    SELECT count(*) FILTER (WHERE m.via_webhook = v_hook.id), min(m.created_at) FILTER (WHERE m.via_webhook = v_hook.id),
           count(*), min(m.created_at)
      INTO v_hook_count, v_hook_oldest, v_group_count, v_group_oldest
      FROM chat.messages m
     WHERE m.chat_id = v_hook.chat_id AND m.deleted_at IS NULL
       AND m.created_at > now() - interval '1 minute' AND m.via_webhook IS NOT NULL;
    IF v_hook_count >= 20 OR v_group_count >= 60 THEN
        v_wait := GREATEST(CASE WHEN v_hook_count >= 20 THEN v_hook_oldest END,
                           CASE WHEN v_group_count >= 60 THEN v_group_oldest END) + interval '1 minute';
        RETURN jsonb_build_object('ok', false, 'error', 'rate_limited',
            'retry_after', GREATEST(1, ceil(extract(epoch FROM v_wait - now()))::integer));
    END IF;

    INSERT INTO chat.messages(id, chat_id, sender_user_id, content, content_type, to_user_ids, via_webhook)
    VALUES (v_message_id, v_hook.chat_id, NULL, p_content, 'text', NULLIF(v_to, '{}'), v_hook.id);
    IF NOT FOUND THEN
        -- A topic closed or lost its last target while we waited. Do not record a delivery.
        RETURN jsonb_build_object('ok', false, 'error', 'group_unavailable');
    END IF;
    IF v_key IS NOT NULL THEN
        INSERT INTO chat.group_webhook_deliveries(webhook_id, idempotency_key, message_id, content_sha256)
        VALUES (v_hook.id, v_key, v_message_id, v_digest);
    END IF;
    UPDATE chat.group_webhooks w SET last_used_at = now() WHERE w.id = v_hook.id;
    RETURN jsonb_build_object('ok', true, 'message_id', v_message_id);
END;
$_$;

-- BEFORE INSERT triggers run in name order. Let messages_a_lock_agent_devices and messages_a_lock_line
-- obtain the locks in the normal order. Recheck before messages_join_topic_participants can add back
-- a recipient who left while the webhook waited. Never turn a targeted message into a broadcast.
CREATE FUNCTION chat_private.check_topic_webhook_destination() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM chat.chats c WHERE c.id = NEW.chat_id AND c.kind = 'topic') THEN
        RETURN NEW;
    END IF;
    IF NOT EXISTS (
        SELECT 1 FROM chat.chats t JOIN chat.chats s ON s.id = t.source_chat_id
         WHERE t.id = NEW.chat_id AND t.status = 'active' AND s.kind = 'group' AND s.status = 'active'
    ) THEN
        RETURN NULL;
    END IF;
    IF cardinality(NEW.to_user_ids) > 0 THEN
        NEW.to_user_ids := ARRAY(
            SELECT t.id FROM unnest(NEW.to_user_ids) WITH ORDINALITY AS t(id, ord)
             WHERE EXISTS (SELECT 1 FROM chat.active_members m WHERE m.chat_id = NEW.chat_id AND m.user_id = t.id)
             ORDER BY t.ord
        );
        IF cardinality(NEW.to_user_ids) = 0 THEN RETURN NULL; END IF;
    END IF;
    RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION chat_private.check_topic_webhook_destination() FROM PUBLIC, anon, authenticated, service_role;

-- Bound the wait for SHARE ROW EXCLUSIVE on the live message table.
SET LOCAL lock_timeout = '5s';
CREATE TRIGGER messages_a_webhook_destination BEFORE INSERT ON chat.messages
    FOR EACH ROW WHEN (NEW.via_webhook IS NOT NULL)
    EXECUTE FUNCTION chat_private.check_topic_webhook_destination();
