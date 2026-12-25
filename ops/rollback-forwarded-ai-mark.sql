-- Stops marking. The columns and the view keep them: dropping a view column would drop every function that
-- returns the view's rows, and marks already written stay true. Applying the release again picks them up.
BEGIN;
SET LOCAL lock_timeout = '5s';
SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('gugu:foundation-install:v1', 0));
DO $order$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM gugu_install.releases WHERE version = '20261225040000_forwarded_ai_mark')
       OR EXISTS (SELECT 1 FROM gugu_install.releases WHERE version <> 'foundation-v1' AND version > '20261225040000_forwarded_ai_mark') THEN
        RAISE EXCEPTION '20261225040000_forwarded_ai_mark rollback requires its release and no later release';
    END IF;
END $order$;

DROP TRIGGER messages_set_forwarded_ai_mark ON chat.messages;
DROP TRIGGER messages_keep_forwarded_ai_mark ON chat.messages;
DROP FUNCTION chat.set_forwarded_ai_mark();
CREATE OR REPLACE FUNCTION chat.workspace_item_last_agent_editor() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  editor text := CASE WHEN TG_OP = 'INSERT' THEN COALESCE(NEW.updated_by, NEW.created_by)
                      WHEN NEW.updated_at IS DISTINCT FROM OLD.updated_at THEN NEW.updated_by END;
BEGIN
  IF editor IS NOT NULL AND EXISTS (SELECT 1 FROM identity.users u WHERE u.id = editor AND u.type = 'agent') THEN
    NEW.last_agent_editor := editor;
  END IF;
  RETURN NEW;
END;
$$;
DO $copies$
DECLARE r record; definition text;
BEGIN
    FOR r IN SELECT * FROM (VALUES
        ('chat.attachment_place_share(uuid,text,text,text,text,boolean)', 'RETURN QUERY SELECT v_placed, 1, chat.workspace_item_envelope(v_placed), NULL::UUID;', 'PERFORM chat.file_copy_keeps_maker(v_placed, v_item.id, NULL); ', 1),
        ('chat.attachment_place_forward(text,text,text,text,boolean,text)', 'RETURN QUERY SELECT v_placed, 1, chat.workspace_item_envelope(v_placed), NULL::UUID;', 'PERFORM chat.file_copy_keeps_maker(v_placed, v_source_item.id, v_source.id); ', 2),
        ('chat.workspace_copy_as(text,text,text,text)', 'RETURN QUERY', 'PERFORM chat.file_copy_keeps_maker(v_id, v_item.id, NULL); ', 1)
    ) AS patches(signature, anchor, line, expected)
    LOOP
        SELECT pg_get_functiondef(r.signature::regprocedure) INTO definition;
        IF (length(definition) - length(replace(definition, r.line || r.anchor, ''))) / length(r.line || r.anchor) <> r.expected THEN
            RAISE EXCEPTION 'Unexpected predecessor: %', r.signature;
        END IF;
        EXECUTE replace(definition, r.line || r.anchor, r.anchor);
        -- Replacing a function takes its API grant away (event trigger), so it is given back.
        EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO authenticated', r.signature);
    END LOOP;
END $copies$;
DROP FUNCTION chat.file_copy_keeps_maker(uuid,uuid,text);
DROP FUNCTION chat.file_made_by_agent(uuid);
DO $erase$
DECLARE
    proc constant regprocedure := 'identity.erase_human_account(text,text)'::regprocedure;
    definition text := pg_get_functiondef(proc);
    old constant text := E'    PERFORM chat.keep_marks_of_erased_agents(delete_user_ids);\n    DELETE FROM identity.users WHERE id = p_user_id AND type = ''human'';\n';
BEGIN
    IF (length(definition) - length(replace(definition, old, ''))) <> length(old) THEN
        RAISE EXCEPTION 'Unexpected body of %', proc;
    END IF;
    EXECUTE replace(definition, old, E'    DELETE FROM identity.users WHERE id = p_user_id AND type = ''human'';\n');
END $erase$;
DROP FUNCTION chat.keep_marks_of_erased_agents(text[]);

CREATE OR REPLACE FUNCTION chat.message_row(p_message_id text) RETURNS jsonb
    LANGUAGE plpgsql STABLE SECURITY DEFINER
    SET search_path TO ''
    AS $$
DECLARE m chat.messages%ROWTYPE; v_ev bigint; reply_sender text; reply_content text; actor text; meta jsonb;
BEGIN
    SELECT * INTO m FROM chat.messages WHERE id = p_message_id;
    IF NOT FOUND THEN RETURN NULL; END IF;
    v_ev := chat.message_ev(m.id, m.seq);
    IF m.reply_to_message_id IS NOT NULL THEN
        SELECT q.sender_user_id, left(COALESCE(q.content, ''), 280) INTO reply_sender, reply_content
          FROM chat.messages q WHERE q.id = m.reply_to_message_id AND q.deleted_at IS NULL AND NOT q.is_whisper;
    END IF;
    -- file_resolve_as answers a signed-in caller only; a write with no caller (a server job) leaves it empty.
    IF m.content_type = 'attachment' AND m.deleted_at IS NULL AND (m.file_version IS NOT NULL OR m.file_blob_id IS NOT NULL)
       AND (SELECT auth.uid()) IS NOT NULL THEN
        actor := CASE WHEN m.sender_user_id IS NOT NULL AND chat.is_acting_as(m.sender_user_id) THEN m.sender_user_id
                      ELSE (SELECT auth.uid()::text) END;
        IF actor IS NOT NULL AND chat.can_read_message(m.id, actor) THEN
            meta := chat.file_resolve_as(jsonb_build_object('message_id', m.id), actor) - ARRAY['bucket_id', 'object_name'];
        END IF;
    END IF;
    RETURN jsonb_build_object(
        'id', m.id, 'chat_id', m.chat_id, 'sender_user_id', m.sender_user_id, 'to_user_ids', m.to_user_ids, 'seq', m.seq,
        'content', CASE WHEN m.deleted_at IS NULL THEN m.content END, 'content_type', m.content_type,
        'reply_to_message_id', m.reply_to_message_id, 'reply_to_sender_user_id', reply_sender,
        'reply_to_content', reply_content, 'retracted_at', m.retracted_at, 'created_at', m.created_at,
        'deleted_at', m.deleted_at, 'forwarded_from_message_id', m.forwarded_from_message_id,
        'thread_root_id', m.thread_root_id, 'edited_at', m.edited_at, 'is_whisper', m.is_whisper,
        'is_thread_root', m.is_thread_root, 'client_message_id', m.client_message_id, 'via_app', m.via_app,
        'sent_by_agent', m.sent_by_agent, 'agent_sender', NULL, 'file_item_id', m.file_item_id,
        'file_version', m.file_version, 'file_blob_id', m.file_blob_id, 'file_metadata', meta,
        'is_sticker', m.is_sticker, 'send_group_id', m.send_group_id, 'send_group_size', m.send_group_size, 'annotations', m.annotations,
        'via_webhook', m.via_webhook, 'via_webhook_name', chat_private.group_webhook_name(m.via_webhook),
        'ev', v_ev,
        'reactions', COALESCE((SELECT jsonb_agg(jsonb_build_object('user_id', r.user_id, 'emoji', r.emoji) ORDER BY r.created_at, r.id)
            FROM chat.message_reactions r WHERE r.message_id = m.id), '[]'::jsonb),
        'deliveries', COALESCE((SELECT jsonb_agg(jsonb_build_object('status', d.status, 'device_id', d.device_id) ORDER BY d.device_id)
            FROM chat.message_deliveries d WHERE d.message_id = m.id), '[]'::jsonb),
        'delivery_blocks', COALESCE((SELECT jsonb_agg(jsonb_build_object('agent_user_id', b.agent_user_id, 'reason', b.reason) ORDER BY b.agent_user_id)
            FROM chat.message_agent_delivery_blocks b WHERE b.message_id = m.id), '[]'::jsonb),
        -- The agents this message woke, written with it (20261214021700); none on a deleted message's tombstone, as
        -- chat.message_agent_wakes reads none for it.
        'wakes', CASE WHEN m.deleted_at IS NULL THEN COALESCE((SELECT jsonb_agg(w.agent_user_id ORDER BY w.agent_user_id)
            FROM chat.message_agent_wakes w WHERE w.message_id = m.id), '[]'::jsonb) ELSE '[]'::jsonb END);
END $$;

DELETE FROM gugu_install.releases WHERE version = '20261225040000_forwarded_ai_mark';
COMMIT;
