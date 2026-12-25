-- What an agent made keeps saying so when it travels (China edition "AI generated" labelling): a forward of an agent's
-- message, and a message carrying a file an agent made. Other sends are untouched: who wrote them is already told by the
-- sender and sent_by_agent. Only the server decides the value. Messages already sent are not rewritten: a forward looks
-- back along the chain it comes from. An agent made a file when it created it or changed its content
-- (created_by, last_agent_editor).
SET LOCAL lock_timeout = '5s';

ALTER TABLE chat.messages ADD COLUMN IF NOT EXISTS ai_generated boolean;
COMMENT ON COLUMN chat.messages.ai_generated IS 'A forward of something an agent wrote (directly or through earlier forwards), or a message carrying a file an agent made or changed. true or false: the server judged it when the message was written. NULL: not judged (no folder file and not a forward, or written before this column). A true is never taken back.';

-- A copy of a file is created_by whoever copied it, so a copy records what its source was.
ALTER TABLE chat.workspace_items ADD COLUMN IF NOT EXISTS made_by_agent boolean;
COMMENT ON COLUMN chat.workspace_items.made_by_agent IS 'For a copy: whether an agent made or changed what it was copied from, or has changed the copy since. Also true once the agent that did is erased. NULL: created_by and last_agent_editor say.';

CREATE OR REPLACE FUNCTION chat.file_made_by_agent(p_item uuid) RETURNS boolean
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO ''
    AS $$
    SELECT COALESCE(w.made_by_agent, u.type = 'agent' OR w.last_agent_editor IS NOT NULL, false)
      FROM chat.workspace_items w LEFT JOIN identity.users u ON u.id = w.created_by
     WHERE w.id = p_item
$$;
REVOKE ALL ON FUNCTION chat.file_made_by_agent(uuid) FROM PUBLIC, anon, authenticated, service_role;

-- A copy's last_agent_editor is set by the copying itself when an agent copies, so a copy goes by what it recorded, and
-- turns when an agent changes its content: the trigger that already sees that keeps it. Replacing its function takes no
-- lock on the table.
CREATE OR REPLACE FUNCTION chat.workspace_item_last_agent_editor() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  editor text := CASE WHEN TG_OP = 'INSERT' THEN COALESCE(NEW.updated_by, NEW.created_by)
                      WHEN NEW.updated_at IS DISTINCT FROM OLD.updated_at THEN NEW.updated_by END;
BEGIN
  IF editor IS NOT NULL AND EXISTS (SELECT 1 FROM identity.users u WHERE u.id = editor AND u.type = 'agent') THEN
    NEW.last_agent_editor := editor;
    -- A copy of a person's file, now changed by an agent. An insert keeps what the copying recorded.
    IF TG_OP = 'UPDATE' AND NEW.made_by_agent IS FALSE THEN NEW.made_by_agent := true; END IF;
  END IF;
  RETURN NEW;
END;
$$;

-- A copy taken from a message's own bytes (a whisper's file) has no source item: the message says.
CREATE OR REPLACE FUNCTION chat.file_copy_keeps_maker(p_copy uuid, p_source_item uuid, p_source_message text) RETURNS void
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO ''
    AS $$
    UPDATE chat.workspace_items SET made_by_agent = CASE
        WHEN p_source_item IS NOT NULL THEN COALESCE(chat.file_made_by_agent(p_source_item), false)
        ELSE COALESCE((SELECT m.ai_generated OR m.sent_by_agent OR COALESCE(u.type = 'agent', false)
                         FROM chat.messages m LEFT JOIN identity.users u ON u.id = m.sender_user_id
                        WHERE m.id = p_source_message), false)
    END
     WHERE id = p_copy
$$;
REVOKE ALL ON FUNCTION chat.file_copy_keeps_maker(uuid,uuid,text) FROM PUBLIC, anon, authenticated, service_role;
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
        IF (length(definition) - length(replace(definition, r.anchor, ''))) / length(r.anchor) <> r.expected THEN
            RAISE EXCEPTION 'Unexpected predecessor: %', r.signature;
        END IF;
        EXECUTE replace(definition, r.anchor, r.line || r.anchor);
        -- Replacing a function takes its API grant away (event trigger), so it is given back.
        EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO authenticated', r.signature);
    END LOOP;
END $copies$;


CREATE OR REPLACE FUNCTION chat.set_forwarded_ai_mark() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $$
BEGIN
    IF TG_OP = 'UPDATE' THEN
        -- A true stays: the server may add one (below, when an agent is erased), nothing takes one back.
        NEW.ai_generated := CASE WHEN NEW.ai_generated IS TRUE THEN true ELSE OLD.ai_generated END;
        RETURN NEW;
    END IF;
    -- The depth bound keeps a long chain cheap.
    NEW.ai_generated := COALESCE(chat.file_made_by_agent(NEW.file_item_id), false) OR EXISTS (
        WITH RECURSIVE chain AS (
            SELECT m.forwarded_from_message_id, m.ai_generated, m.sent_by_agent, m.sender_user_id, m.file_item_id, 1 AS depth
              FROM chat.messages m WHERE m.id = NEW.forwarded_from_message_id
            UNION ALL
            SELECT m.forwarded_from_message_id, m.ai_generated, m.sent_by_agent, m.sender_user_id, m.file_item_id, c.depth + 1
              FROM chain c JOIN chat.messages m ON m.id = c.forwarded_from_message_id
             WHERE c.depth < 32
        )
        SELECT 1 FROM chain c LEFT JOIN identity.users u ON u.id = c.sender_user_id
         WHERE c.ai_generated OR c.sent_by_agent OR u.type = 'agent' OR chat.file_made_by_agent(c.file_item_id)
    );
    RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION chat.set_forwarded_ai_mark() FROM PUBLIC, anon, authenticated, service_role;

-- WHEN keeps plain text sends from calling the function at all; a caller's own true is reset like any other.
CREATE TRIGGER messages_set_forwarded_ai_mark BEFORE INSERT ON chat.messages FOR EACH ROW
    WHEN (NEW.forwarded_from_message_id IS NOT NULL OR NEW.file_item_id IS NOT NULL OR NEW.ai_generated)
    EXECUTE FUNCTION chat.set_forwarded_ai_mark();
CREATE TRIGGER messages_keep_forwarded_ai_mark BEFORE UPDATE ON chat.messages FOR EACH ROW
    WHEN (NEW.ai_generated IS DISTINCT FROM OLD.ai_generated)
    EXECUTE FUNCTION chat.set_forwarded_ai_mark();

-- What clients read: the view (new column last) and the row the sync and open-chat paths send.
CREATE OR REPLACE VIEW chat.messages_view WITH (security_invoker='true') AS
 SELECT id,
    chat_id,
    sender_user_id,
    to_user_ids,
    sender_name,
    sender_avatar,
    seq,
    content,
    content_type,
    reply_to_message_id,
    reply_to_sender_user_id,
    reply_to_sender_name,
    reply_to_content,
    deleted_at,
    deleted_for_user_ids,
    retracted_at,
    created_at,
    forwarded_from_message_id,
    thread_root_id,
    edited_at,
    is_whisper,
    is_thread_root,
    client_message_id,
    is_imported_history_root,
    via_app,
    file_item_id,
    file_version,
    sent_by_agent,
    agent_sender,
    file_blob_id,
        CASE
            WHEN ((content_type = 'attachment'::text) AND ((file_version IS NOT NULL) OR (file_blob_id IS NOT NULL)) AND (( SELECT auth.uid() AS uid) IS NOT NULL)) THEN (chat.file_resolve_as(jsonb_build_object('message_id', id), (( SELECT auth.uid() AS uid))::text) - ARRAY['bucket_id'::text, 'object_name'::text])
            ELSE NULL::jsonb
        END AS file_metadata,
    send_group_id,
    send_group_size,
    annotations,
    via_webhook,
    via_webhook_name,
    chat.message_ev(id, seq) AS ev,
    is_sticker,
    ai_generated
   FROM ( SELECT m_1.id,
            m_1.chat_id,
            m_1.sender_user_id,
            m_1.to_user_ids,
                CASE
                    WHEN (m_1.via_webhook IS NOT NULL) THEN chat_private.group_webhook_name(m_1.via_webhook)
                    WHEN ((m_1.sender_user_id IS NULL) AND (m_1.content_type <> 'system'::text)) THEN '已注销用户'::text
                    ELSE COALESCE(su.display_name, '未知用户'::text)
                END AS sender_name,
            su.avatar AS sender_avatar,
            m_1.seq,
            m_1.content,
            m_1.content_type,
            m_1.reply_to_message_id,
            ( SELECT rp.reply_to_sender_user_id
                   FROM chat.message_reply_preview_for(m_1.reply_to_message_id, ( SELECT (auth.uid())::text AS uid)) rp(reply_to_message_id, reply_to_sender_user_id, reply_to_sender_name, reply_to_content)) AS reply_to_sender_user_id,
            ( SELECT rp.reply_to_sender_name
                   FROM chat.message_reply_preview_for(m_1.reply_to_message_id, ( SELECT (auth.uid())::text AS uid)) rp(reply_to_message_id, reply_to_sender_user_id, reply_to_sender_name, reply_to_content)) AS reply_to_sender_name,
            ( SELECT rp.reply_to_content
                   FROM chat.message_reply_preview_for(m_1.reply_to_message_id, ( SELECT (auth.uid())::text AS uid)) rp(reply_to_message_id, reply_to_sender_user_id, reply_to_sender_name, reply_to_content)) AS reply_to_content,
            m_1.deleted_at,
            m_1.deleted_for_user_ids,
            m_1.retracted_at,
            m_1.created_at,
            m_1.forwarded_from_message_id,
            m_1.thread_root_id,
            m_1.edited_at,
            m_1.is_whisper,
            m_1.is_thread_root,
            m_1.client_message_id,
            COALESCE((m_1.client_message_id ~ '^session-import-root:[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'::text), false) AS is_imported_history_root,
            m_1.via_app,
            m_1.file_item_id,
            m_1.file_version,
            m_1.sent_by_agent,
                CASE
                    WHEN (m_1.sender_user_id = ( SELECT (auth.uid())::text AS uid)) THEN ( SELECT jsonb_build_object('id', a.agent_user_id, 'name', a.agent_name) AS jsonb_build_object
                       FROM chat.message_agent_sends a
                      WHERE ((a.message_id = m_1.id) AND (a.owner_user_id = ( SELECT (auth.uid())::text AS uid))))
                    ELSE NULL::jsonb
                END AS agent_sender,
            m_1.file_blob_id,
            m_1.send_group_id,
            m_1.send_group_size,
            m_1.annotations,
            m_1.via_webhook,
            chat_private.group_webhook_name(m_1.via_webhook) AS via_webhook_name,
            m_1.is_sticker,
            m_1.ai_generated
           FROM (chat.messages m_1
             LEFT JOIN identity.users su ON ((su.id = m_1.sender_user_id)))) m;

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
        'sent_by_agent', m.sent_by_agent, 'ai_generated', m.ai_generated, 'agent_sender', NULL, 'file_item_id', m.file_item_id,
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

-- Erasing an account takes its agents along, and their messages and files then name nobody. What an agent made is written
-- down first, while it can still be told.
CREATE OR REPLACE FUNCTION chat.keep_marks_of_erased_agents(p_ids text[]) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $$
DECLARE
    agents text[];
BEGIN
    SELECT array_agg(u.id) INTO agents FROM identity.users u WHERE u.id = ANY(p_ids) AND u.type = 'agent';
    IF agents IS NULL THEN RETURN; END IF;
    UPDATE chat.messages m SET ai_generated = true
     WHERE m.sender_user_id = ANY(agents) AND m.ai_generated IS DISTINCT FROM true;
    -- What an agent sent in its owner's name.
    UPDATE chat.messages m SET ai_generated = true
      FROM chat.message_agent_sends a
     WHERE a.agent_user_id = ANY(agents) AND m.id = a.message_id AND m.ai_generated IS DISTINCT FROM true;
    PERFORM chat.lock_lines(ARRAY(SELECT w.chat_id FROM chat.workspace_items w
                                   WHERE w.created_by = ANY(agents) OR w.last_agent_editor = ANY(agents)));
    UPDATE chat.workspace_items SET made_by_agent = true
     WHERE (created_by = ANY(agents) OR last_agent_editor = ANY(agents)) AND made_by_agent IS DISTINCT FROM true;
END;
$$;
REVOKE ALL ON FUNCTION chat.keep_marks_of_erased_agents(text[]) FROM PUBLIC, anon, authenticated, service_role;
DO $erase$
DECLARE
    proc constant regprocedure := 'identity.erase_human_account(text,text)'::regprocedure;
    definition text := pg_get_functiondef(proc);
    old constant text := E'    DELETE FROM identity.users WHERE id = p_user_id AND type = ''human'';\n';
BEGIN
    IF (length(definition) - length(replace(definition, old, ''))) <> length(old) THEN
        RAISE EXCEPTION 'Unexpected body of %', proc;
    END IF;
    EXECUTE replace(definition, old, E'    PERFORM chat.keep_marks_of_erased_agents(delete_user_ids);\n' || old);
END $erase$;
