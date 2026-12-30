-- @@@topic-join-notice Adding a person or an agent to a topic writes a line in its timeline, as joining a group does.
-- It is a line of the timeline only: not a reply in the topic's count, not its latest message (no preview, no list event,
-- no move up the list), never unread and waking nobody (no sender, names no one). Whoever joins by speaking or by being
-- @-mentioned is written straight into chat_members (chat.join_topic_participants) and gets no line.

CREATE FUNCTION chat_private.is_topic_join_notice(p_sender_user_id text, p_client_message_id text) RETURNS boolean
    LANGUAGE sql IMMUTABLE PARALLEL SAFE
    RETURN p_sender_user_id IS NULL AND COALESCE(p_client_message_id LIKE 'topic-member-joined:%', false);
-- chat_private is outside gg_revoke_public_execute_on_new_function: only the functions that call it need it.
REVOKE ALL ON FUNCTION chat_private.is_topic_join_notice(text, text) FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION chat.insert_group_member(p_chat_id text, p_user_id text, p_listen_mode text DEFAULT 'active'::text, p_announce boolean DEFAULT true) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $$
DECLARE v_joined BOOLEAN; v_message_id TEXT; v_kind TEXT;
BEGIN
    -- 已经在群里的不动:他现在的档位是群主或 agent 主人定的;也不再发一行提示。
    v_joined := false;
    IF NOT EXISTS (SELECT 1 FROM chat.active_members m WHERE m.chat_id = p_chat_id AND m.user_id = p_user_id) THEN
        INSERT INTO chat.chat_members(chat_id, user_id, role, listen_mode)
        VALUES (p_chat_id, p_user_id, 'member', p_listen_mode)
        ON CONFLICT (chat_id, user_id) DO NOTHING;
        v_joined := FOUND;
    END IF;
    IF chat.is_agent_user(p_user_id) THEN
        INSERT INTO chat.group_agent_states(chat_id,agent_user_id,functional_role,capability_roles,last_action,updated_at)
        VALUES (p_chat_id,p_user_id,'member',ARRAY['member']::TEXT[],'已加入群聊',now())
        ON CONFLICT (chat_id,agent_user_id) DO NOTHING;
    END IF;
    -- #6386 入群灰字:没有发信人、不点名,所以不唤醒任何 agent(#6860);入群者 id 编在 client_message_id
    -- (<种类>:<消息 id>:<uid>),客户端据此画可点的 @。私聊没有这一行。话题的那一行另起一个种类(@@@topic-join-notice):
    -- 不认得它的客户端照原文显示,❌ 说成「加入了群聊」。靠说话或被 @ 进话题的不走这里,所以没有这一行。
    SELECT kind INTO v_kind FROM chat.chats WHERE id = p_chat_id;
    IF v_joined AND p_announce AND v_kind IN ('group', 'topic') THEN
        v_message_id := gen_random_uuid()::text;
        INSERT INTO chat.messages (id, chat_id, sender_user_id, content, content_type, client_message_id)
        VALUES (
            v_message_id, p_chat_id, NULL,
            COALESCE((SELECT NULLIF(trim(u.display_name), '') FROM identity.users u WHERE u.id = p_user_id), '新成员')
                || CASE v_kind WHEN 'topic' THEN ' 加入了话题' ELSE ' 加入了群聊' END,
            'system',
            CASE v_kind WHEN 'topic' THEN 'topic-member-joined:' ELSE 'member-joined:' END || v_message_id || ':' || p_user_id
        );
    END IF;
END;
$$;

CREATE OR REPLACE FUNCTION chat_private.is_public_list_message(m chat.messages) RETURNS boolean
    LANGUAGE sql IMMUTABLE PARALLEL SAFE
    AS $$
    SELECT m.thread_root_id IS NULL AND NOT m.is_whisper AND m.deleted_at IS NULL
       AND NOT chat.is_pending_delivery(m.id, m.content_type, m.sender_user_id, m.client_message_id)
       AND NOT chat_private.is_topic_join_notice(m.sender_user_id, m.client_message_id)
$$;

CREATE OR REPLACE FUNCTION chat.update_chat_last_message() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'chat', 'public'
    AS $$
BEGIN
    -- @@@reply-marks-root - a reply makes its root a topic root (20261110050000). Kept in this AFTER INSERT function, which
    -- every message insert already runs, so no trigger is added to chat.messages. Only the first reply writes the root.
    IF NEW.thread_root_id IS NOT NULL THEN
        UPDATE chat.messages
           SET is_thread_root = true
         WHERE id = NEW.thread_root_id
           AND chat_id = NEW.chat_id
           AND thread_root_id IS NULL
           AND NOT is_whisper
           AND NOT is_thread_root;
    END IF;
    IF NEW.is_whisper OR chat_private.is_topic_join_notice(NEW.sender_user_id, NEW.client_message_id) THEN
        -- whisper 和话题的入群灰字不进共享预览、不把会话顶上来;这一次写只为把分配过的 seq 发布出去(见文件头)。
        UPDATE chat.chats SET updated_at = now() WHERE id = NEW.chat_id;
        RETURN NEW;
    END IF;
    UPDATE chat.chats
    SET
        last_message_at      = NEW.created_at,
        last_message_preview = chat.message_preview(NEW.content, NEW.content_type),
        updated_at           = now()
    WHERE id = NEW.chat_id;
    RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION chat.recompute_chat_last_message(p_chat_id text) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'chat', 'public'
    AS $$
BEGIN
    PERFORM chat.lock_lines(ARRAY[p_chat_id]); -- @@@line-first: the line before the chats row (gugu-dev#2284)
    UPDATE chat.chats c
    SET
        last_message_at      = latest.created_at,
        last_message_preview = latest.preview,
        updated_at           = now()
    FROM (
        SELECT
            m.created_at,
            chat.message_preview(m.content, m.content_type) AS preview
        FROM chat.messages m
        WHERE m.chat_id = p_chat_id
          AND m.deleted_at IS NULL
          AND NOT m.is_whisper
          AND NOT chat_private.is_topic_join_notice(m.sender_user_id, m.client_message_id)
        ORDER BY m.seq DESC, m.created_at DESC
        LIMIT 1
    ) latest
    WHERE c.id = p_chat_id;

    IF NOT FOUND THEN
        UPDATE chat.chats
        SET
            last_message_at      = NULL,
            last_message_preview = NULL,
            updated_at           = now()
        WHERE id = p_chat_id;
    END IF;
END;
$$;

DO $patch$
DECLARE r record; def text;
BEGIN
    FOR r IN SELECT * FROM (VALUES
        ('chat.publish_message_change(text,bigint,boolean)'::regprocedure,
         $old$AND NOT chat.is_pending_delivery(m.id, m.content_type, m.sender_user_id, m.client_message_id);
$old$,
         $new$AND NOT chat.is_pending_delivery(m.id, m.content_type, m.sender_user_id, m.client_message_id)
                AND NOT chat_private.is_topic_join_notice(m.sender_user_id, m.client_message_id);
$new$),
        ('chat.list_topics_of_chat(text,text,text)'::regprocedure,
         $old$WHERE m.chat_id = t.id AND m.deleted_at IS NULL
$old$,
         $new$WHERE m.chat_id = t.id AND m.deleted_at IS NULL
            AND NOT chat_private.is_topic_join_notice(m.sender_user_id, m.client_message_id)
$new$)
    ) v(fn, old, new) LOOP
        def := pg_get_functiondef(r.fn);
        IF (length(def) - length(replace(def, r.old, ''))) / length(r.old) <> 1 THEN
            RAISE EXCEPTION 'Unexpected % definition', r.fn;
        END IF;
        EXECUTE replace(def, r.old, r.new);
    END LOOP;
END $patch$;

REVOKE ALL ON FUNCTION chat.publish_message_change(text, bigint, boolean) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION chat.list_topics_of_chat(text, text, text) TO authenticated, service_role;

-- @@@topic-add Inviting into a topic seats people explicitly, through the one join entry above, so the line is written.
-- Who may: the same as pulling someone in by @ (chat.join_topic_participants) — a member of the source group, pulling a
-- member of the source group. A client sends its addressed invitation message afterwards; that wakes an agent invited.
CREATE FUNCTION chat.add_topic_members(p_chat_id text, p_user_ids text[]) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $$
DECLARE
    v_actor text := chat.require_group_actor((SELECT auth.uid())::text);
    v_source text;
    v_user text;
    v_denial text;
BEGIN
    PERFORM chat.lock_lines(ARRAY[p_chat_id]); -- @@@line-first: the line before the chats row (gugu-dev#2284)
    SELECT source_chat_id INTO v_source FROM chat.chats WHERE id = p_chat_id AND kind = 'topic' FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'not_a_topic'; END IF;
    -- Asked first: group_add_denial answers nothing for somebody already seated, whoever asks.
    IF NOT chat.is_chat_member(v_source, v_actor) THEN RAISE EXCEPTION 'actor_not_member'; END IF;
    FOREACH v_user IN ARRAY p_user_ids LOOP
        v_denial := chat.group_add_denial(p_chat_id, v_user, v_actor);
        IF v_denial IS NOT NULL THEN RAISE EXCEPTION '%', v_denial; END IF;
        PERFORM chat.insert_group_member(p_chat_id, v_user, CASE WHEN identity.is_bot(v_user) THEN 'passive' ELSE 'active' END);
    END LOOP;
END;
$$;
REVOKE ALL ON FUNCTION chat.add_topic_members(text, text[]) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION chat.add_topic_members(text, text[]) TO authenticated;
