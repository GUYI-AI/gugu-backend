-- Takes 20261226189400_topic_join_notice back. Notice rows already written stay: clients show their stored sentence.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL search_path = pg_catalog;
SELECT pg_advisory_xact_lock(hashtextextended('gugu:foundation-install:v1', 0));
DO $order$
BEGIN
    IF (SELECT max(version) FROM gugu_install.releases WHERE version <> 'foundation-v1')
        IS DISTINCT FROM '20261226189400_topic_join_notice' THEN
        RAISE EXCEPTION 'Rollback requires 20261226189400_topic_join_notice as the latest release';
    END IF;
END $order$;

CREATE OR REPLACE FUNCTION chat.insert_group_member(p_chat_id text, p_user_id text, p_listen_mode text DEFAULT 'active'::text, p_announce boolean DEFAULT true) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $$
DECLARE v_joined BOOLEAN; v_message_id TEXT;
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
    -- (member-joined:<消息 id>:<uid>),客户端据此画可点的 @。私聊、话题没有这一行。
    IF v_joined AND p_announce AND EXISTS (SELECT 1 FROM chat.chats WHERE id = p_chat_id AND kind = 'group') THEN
        v_message_id := gen_random_uuid()::text;
        INSERT INTO chat.messages (id, chat_id, sender_user_id, content, content_type, client_message_id)
        VALUES (
            v_message_id, p_chat_id, NULL,
            COALESCE((SELECT NULLIF(trim(u.display_name), '') FROM identity.users u WHERE u.id = p_user_id), '新成员') || ' 加入了群聊',
            'system',
            'member-joined:' || v_message_id || ':' || p_user_id
        );
    END IF;
END;
$$;

CREATE OR REPLACE FUNCTION chat_private.is_public_list_message(m chat.messages) RETURNS boolean
    LANGUAGE sql IMMUTABLE PARALLEL SAFE
    AS $$
    SELECT m.thread_root_id IS NULL AND NOT m.is_whisper AND m.deleted_at IS NULL
       AND NOT chat.is_pending_delivery(m.id, m.content_type, m.sender_user_id, m.client_message_id)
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
    IF NEW.is_whisper THEN
        -- whisper 不进共享预览;这一次写只为把分配过的 seq 发布出去(见文件头)。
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
         $old$AND NOT chat.is_pending_delivery(m.id, m.content_type, m.sender_user_id, m.client_message_id)
                AND NOT chat_private.is_topic_join_notice(m.sender_user_id, m.client_message_id);
$old$,
         $new$AND NOT chat.is_pending_delivery(m.id, m.content_type, m.sender_user_id, m.client_message_id);
$new$),
        ('chat.list_topics_of_chat(text,text,text)'::regprocedure,
         $old$WHERE m.chat_id = t.id AND m.deleted_at IS NULL
            AND NOT chat_private.is_topic_join_notice(m.sender_user_id, m.client_message_id)
$old$,
         $new$WHERE m.chat_id = t.id AND m.deleted_at IS NULL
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
DROP FUNCTION chat.add_topic_members(text, text[]);
DROP FUNCTION chat_private.is_topic_join_notice(text, text);
DELETE FROM gugu_install.releases WHERE version = '20261226189400_topic_join_notice';
COMMIT;
