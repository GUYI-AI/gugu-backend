-- A system notice cannot be the source of a topic, and a topic may be opened without a source.
--
-- A topic's anchor card hangs under its source. A system line ("X opened a topic", a join, a rename) is nobody's
-- message: opened from one, a topic's card hung under another topic's notice, ahead of its own. create_topic now
-- refuses a system line as the caller's source.
--
-- A topic that is not about one message is opened without a source (p_source_message_id NULL or empty): its
-- source_message_id is NULL, so no message carries its card. create_topic writes its "opened a topic" line for every
-- such topic (as it already did for every topic an Agent opens): in the source chat that line alone says it was opened.
-- chats_topic_source_chk now requires a topic's source chat only. Readers of chats.source_message_id: list_rows,
-- list_topics_of_chat and sync_snapshot pass it through as it is; topic_source_state answers 'none' for a topic without
-- a source (it answered 'gone', a deleted source); support_agent.request still reads only a topic grown from a text
-- question in its help group, so a topic opened there without a source stays closed to the support agent.
--
-- create_topic is the one way to open a topic: authenticated loses INSERT on chat.chats, and chats_insert_own, the
-- policy that admitted a row inserted directly (a topic from a system line, past every check above), goes with it.
-- Every chat is created by a SECURITY DEFINER function; no client inserts a chats row itself.
SET LOCAL lock_timeout = '5s';
-- It ALTERs chat.chats, which refuses pending trigger events of writes earlier in the transaction.
SET CONSTRAINTS ALL IMMEDIATE;

DO $migration$
DECLARE
    signature text := 'chat.create_topic(text,text,text,text[],text,text)';
    original_acl aclitem[];
    permission record;
BEGIN
    -- The body below replaces the whole function: only over the predecessor it was written from.
    IF md5(pg_get_functiondef(signature::regprocedure)) <> '93fabe0e6aa9ec9b0f90a454f0653f74' THEN
        RAISE EXCEPTION '% is not the predecessor this release replaces', signature;
    END IF;
    SELECT COALESCE(proacl, acldefault('f', proowner)) INTO original_acl
      FROM pg_proc WHERE oid = signature::regprocedure;
    EXECUTE $definition$
CREATE OR REPLACE FUNCTION chat.create_topic(p_source_chat_id text, p_source_message_id text, p_name text DEFAULT NULL::text, p_member_user_ids text[] DEFAULT NULL::text[], p_as_user_id text DEFAULT NULL::text, p_topic_id text DEFAULT NULL::text)
 RETURNS TABLE(chat_id text, public_id integer, name text, source_chat_id text, source_message_id text, creator_user_id text)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'chat', 'identity', 'public', 'pg_catalog'
AS $function$
#variable_conflict use_column
DECLARE
    v_me TEXT := auth.uid()::text;
    v_actor TEXT;
    v_actor_is_agent BOOLEAN;
    v_actor_owner TEXT;
    v_owner_in_source BOOLEAN;
    v_actor_name TEXT;
    v_source_kind TEXT;
    v_source_message_id TEXT := NULLIF(trim(COALESCE(p_source_message_id, '')), '');
    v_source_hide_history BOOLEAN;
    v_source_content TEXT;
    v_source_author TEXT;
    v_source_is_whisper BOOLEAN;
    v_source_retracted TIMESTAMPTZ;
    v_source_content_type TEXT;
    v_name TEXT;
    v_chat_id TEXT := COALESCE(NULLIF(p_topic_id, ''), gen_random_uuid()::text);
    v_existing chat.chats%ROWTYPE;
    v_members TEXT[];
    v_denial TEXT;
    v_candidate TEXT;
    v_join JSONB;
BEGIN
    IF v_me IS NULL THEN
        RAISE EXCEPTION 'Not authenticated';
    END IF;

    v_actor := COALESCE(NULLIF(trim(COALESCE(p_as_user_id, '')), ''), v_me);
    SELECT u.type = 'agent', u.owner_user_id, u.display_name
      INTO v_actor_is_agent, v_actor_owner, v_actor_name
      FROM identity.users u WHERE u.id = v_actor;
    IF v_actor <> v_me AND NOT (COALESCE(v_actor_is_agent, false) AND v_actor_owner = v_me) THEN
        RAISE EXCEPTION 'Cannot open a topic as %', v_actor;
    END IF;

    SELECT c.kind, c.hide_history INTO v_source_kind, v_source_hide_history
      FROM chat.chats c WHERE c.id = p_source_chat_id;
    IF v_source_kind IS NULL THEN
        RAISE EXCEPTION 'Source chat % not found', p_source_chat_id;
    END IF;
    IF v_source_kind = 'topic' THEN
        RAISE EXCEPTION 'A topic cannot grow out of another topic';
    END IF;

    v_owner_in_source := COALESCE(v_actor_is_agent, false)
        AND v_actor_owner IS NOT NULL
        AND chat.is_chat_member(p_source_chat_id, v_actor_owner);

    IF NOT chat.is_chat_member(p_source_chat_id, v_actor) AND NOT v_owner_in_source THEN
        RAISE EXCEPTION 'Not a member of the source chat';
    END IF;

    -- Serialize equivalent requests before any enrollment or notice is emitted.
    PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('chat.create_topic:' || v_chat_id, 0));
    SELECT c.* INTO v_existing FROM chat.chats c WHERE c.id = v_chat_id;
    IF FOUND THEN
        IF v_existing.kind IS DISTINCT FROM 'topic'
           OR v_existing.source_chat_id IS DISTINCT FROM p_source_chat_id
           OR v_existing.source_message_id IS DISTINCT FROM v_source_message_id
           OR v_existing.creator_user_id IS DISTINCT FROM v_actor THEN
            RAISE EXCEPTION 'topic id already used for another creation' USING ERRCODE = '23505';
        END IF;
        RETURN QUERY
        SELECT c.id, c.public_id, c.name, c.source_chat_id, c.source_message_id, c.creator_user_id
          FROM chat.chats c WHERE c.id = v_chat_id;
        RETURN;
    END IF;

    -- Creating a topic with an agent enrolls it through ordinary source
    -- admission; a pending approval cannot produce a topic-only participant.
    IF v_owner_in_source AND NOT chat.is_chat_member(p_source_chat_id, v_actor) THEN
        v_join := chat.add_group_agent(p_source_chat_id, v_actor, NULL, v_actor);
        IF v_join->>'status' NOT IN ('joined','already_member') THEN
            RAISE EXCEPTION 'agent_join_requires_manager: join the source before opening this topic';
        END IF;
    END IF;
    FOREACH v_candidate IN ARRAY COALESCE(p_member_user_ids, ARRAY[]::TEXT[]) LOOP
        IF NOT chat.is_chat_member(p_source_chat_id, v_candidate)
           AND EXISTS (SELECT 1 FROM identity.users u WHERE u.id = v_candidate AND u.type = 'agent') THEN
            v_join := chat.add_group_agent(p_source_chat_id, v_candidate, NULL, v_actor);
            IF v_join->>'status' NOT IN ('joined','already_member') THEN
                RAISE EXCEPTION 'agent_join_requires_manager: join the source before opening this topic';
            END IF;
        END IF;
    END LOOP;

    -- 不带来源(NULL 或空串)的话题不讲某一条消息:来源为空,下面对来源的检查都不适用。
    IF v_source_message_id IS NOT NULL THEN
        SELECT m.content, m.is_whisper, m.retracted_at, m.content_type, m.sender_user_id
          INTO v_source_content, v_source_is_whisper, v_source_retracted, v_source_content_type, v_source_author
        FROM chat.messages m
        WHERE m.id = v_source_message_id
          AND m.chat_id = p_source_chat_id
          AND m.deleted_at IS NULL;
        IF NOT FOUND THEN
            RAISE EXCEPTION 'Source message % is not a live message of chat %',
                v_source_message_id, p_source_chat_id;
        END IF;

        -- 悄悄话开不出话题:话题对来源线全员可见,而它的名字截自来源消息 ⇒ 开一条就是公开那句话。
        IF COALESCE(v_source_is_whisper, false) THEN
            RAISE EXCEPTION 'A whisper cannot be the source of a topic';
        END IF;

        -- 撤回的消息同理:那句话已经被收回,❌ 不许借话题名把它重新贴到所有人眼前。
        IF v_source_retracted IS NOT NULL THEN
            RAISE EXCEPTION 'A retracted message cannot be the source of a topic';
        END IF;

        -- 系统行(「X 开了话题」、入群、改名……)不是谁说的话,没有哪个话题从它长出来。
        -- 话题不讲某一条消息就不带来源:来源为空,不挂在任何消息下。
        IF v_source_content_type = 'system' THEN
            RAISE EXCEPTION 'A system notice cannot be the source of a topic; open the topic without a source instead';
        END IF;

        IF NOT chat.can_read_message(v_source_message_id, v_actor)
           AND NOT (v_owner_in_source AND chat.can_read_message(v_source_message_id, v_actor_owner)) THEN
            RAISE EXCEPTION 'Source message % is not readable by %', v_source_message_id, v_actor;
        END IF;
    END IF;

    v_name := NULLIF(trim(COALESCE(p_name, '')), '');
    -- 只有正文类消息值得截名:附件会开出「[附件] 季度报表.xlsx (2.1 MB)」,不像人起的名字。
    -- 其余类型和不带来源的话题退回「话题」,用户自己改。
    IF v_name IS NULL AND v_source_content_type = 'text' THEN
        v_name := chat.topic_name_from_message(v_source_content);
    END IF;
    v_name := COALESCE(v_name, '话题');

    -- @@@5856 hide_history 跟着来源线走。不带它 ⇒ 话题默认 false ⇒ 入列触发器给成员置的时间界是 NULL,
    -- 于是「被时间界挡住的人在话题里说一句话(说话即参与)就解锁全部历史」。
    -- 可见继承来源,那道界也得继承。来源线里本来没有界的人不受影响 —— 他们走 can_see_topic_message。
    INSERT INTO chat.chats (id, kind, name, creator_user_id, source_chat_id, source_message_id, hide_history)
    VALUES (v_chat_id, 'topic', v_name, v_actor, p_source_chat_id, v_source_message_id,
            false);

    -- ⚠️ 这道 is_chat_member 与下面 row3 的 `NOT v_owner_in_source OR …` 互补:主人不在来源线时
    -- row3 不过滤,但这里已经先把他踢掉了。动任一处都要看另一处。
    SELECT COALESCE(array_agg(DISTINCT candidate.user_id), ARRAY[]::TEXT[])
    INTO v_members
    FROM unnest(array_append(COALESCE(p_member_user_ids, ARRAY[]::TEXT[]), v_source_author)) AS candidate(user_id)
    WHERE NULLIF(candidate.user_id, '') IS NOT NULL
      AND candidate.user_id <> v_actor
      AND chat.is_chat_member(p_source_chat_id, candidate.user_id);

    INSERT INTO chat.chat_members (chat_id, user_id, role)
    SELECT v_chat_id, v_actor, 'member'
    UNION ALL
    SELECT v_chat_id, v_actor_owner, 'member'
     WHERE v_owner_in_source AND v_actor_owner <> v_actor
    UNION ALL
    SELECT v_chat_id, member_id, 'member' FROM unnest(v_members) AS member_id
     WHERE NOT v_owner_in_source OR member_id <> v_actor_owner
    ON CONFLICT (chat_id, user_id) DO NOTHING;

    INSERT INTO chat.group_agent_states (
        chat_id, agent_user_id, functional_role, capability_roles, last_action, updated_at
    )
    SELECT v_chat_id, u.id, 'member', ARRAY['member']::TEXT[], '已加入话题', now()
    FROM identity.users u
    WHERE u.type = 'agent'
      AND (u.id = v_actor OR u.id = ANY(v_members));

    -- 开话题提示:agent 开的话题都留一行;不带来源的话题(谁开的都一样)也留 —— 主聊天流里只有这一行说它开了。
    IF COALESCE(v_actor_is_agent, false) OR v_source_message_id IS NULL THEN
        INSERT INTO chat.messages (id, chat_id, sender_user_id, content, content_type, client_message_id)
        VALUES (
            gen_random_uuid()::text,
            p_source_chat_id,
            v_actor,
            COALESCE(v_actor_name, CASE WHEN v_actor_is_agent THEN 'Agent' ELSE '成员' END) || ' 开了话题:' || v_name,
            'system',
            'topic-opened:' || v_chat_id
        )
        ON CONFLICT (chat_id, client_message_id) WHERE client_message_id IS NOT NULL DO NOTHING;
    END IF;

    RETURN QUERY
    SELECT c.id, c.public_id, c.name, c.source_chat_id, c.source_message_id, c.creator_user_id
    FROM chat.chats c WHERE c.id = v_chat_id;
END;
$function$;
$definition$;
    -- The foundation's DDL trigger closes CREATE OR REPLACE functions too: restore exactly the predecessor's grants.
    FOR permission IN SELECT grantee, bool_or(is_grantable) AS grantable
      FROM aclexplode(original_acl) WHERE privilege_type = 'EXECUTE' GROUP BY grantee LOOP
        EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO %s%s', signature,
          CASE WHEN permission.grantee = 0 THEN 'PUBLIC' ELSE quote_ident(pg_get_userbyid(permission.grantee)) END,
          CASE WHEN permission.grantable THEN ' WITH GRANT OPTION' ELSE '' END);
    END LOOP;
END;
$migration$;

COMMENT ON FUNCTION chat.create_topic(text,text,text,text[],text,text) IS 'Open a topic from an existing message, or without one (its source is then empty), including source provenance and ordinary creator admission. A system notice cannot be a source. A supplied topic id makes retries idempotent.';

DO $state$
DECLARE
    signature text := 'chat.topic_source_state(text,text)';
    definition text := pg_get_functiondef(signature::regprocedure);
    original_acl aclitem[];
    permission record;
BEGIN
    IF (length(definition) - length(replace(definition, E'    IF v_source_message IS NULL OR v_row.chat_id IS NULL OR v_row.deleted_at IS NOT NULL THEN', ''))) <> length(E'    IF v_source_message IS NULL OR v_row.chat_id IS NULL OR v_row.deleted_at IS NOT NULL THEN')
       OR (length(definition) - length(replace(definition, E'    SELECT m.chat_id, m.created_at, m.is_whisper, m.sender_user_id, m.to_user_ids, m.content, m.deleted_at, m.client_message_id\n', ''))) <> length(E'    SELECT m.chat_id, m.created_at, m.is_whisper, m.sender_user_id, m.to_user_ids, m.content, m.deleted_at, m.client_message_id\n') THEN
        RAISE EXCEPTION 'Unexpected body of %', signature;
    END IF;
    SELECT COALESCE(proacl, acldefault('f', proowner)) INTO original_acl FROM pg_proc WHERE oid = signature::regprocedure;
    definition := replace(definition, E'    IF v_source_message IS NULL OR v_row.chat_id IS NULL OR v_row.deleted_at IS NOT NULL THEN',
        '    IF v_row.chat_id IS NULL OR v_row.deleted_at IS NOT NULL THEN');
    -- A topic opened without a source has none: not a source that is gone.
    EXECUTE replace(definition, E'    SELECT m.chat_id, m.created_at, m.is_whisper, m.sender_user_id, m.to_user_ids, m.content, m.deleted_at, m.client_message_id\n',
        E'    IF v_source_message IS NULL THEN\n        RETURN QUERY SELECT ''none''::TEXT, NULL::TEXT;\n        RETURN;\n    END IF;\n\n    SELECT m.chat_id, m.created_at, m.is_whisper, m.sender_user_id, m.to_user_ids, m.content, m.deleted_at, m.client_message_id\n');
    FOR permission IN SELECT grantee, bool_or(is_grantable) AS grantable
      FROM aclexplode(original_acl) WHERE privilege_type = 'EXECUTE' GROUP BY grantee LOOP
        EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO %s%s', signature,
          CASE WHEN permission.grantee = 0 THEN 'PUBLIC' ELSE quote_ident(pg_get_userbyid(permission.grantee)) END,
          CASE WHEN permission.grantable THEN ' WITH GRANT OPTION' ELSE '' END);
    END LOOP;
END;
$state$;

ALTER TABLE chat.chats DROP CONSTRAINT chats_topic_source_chk;
ALTER TABLE chat.chats ADD CONSTRAINT chats_topic_source_chk CHECK (((kind = 'topic'::text) AND (source_chat_id IS NOT NULL)) OR ((kind <> 'topic'::text) AND (source_chat_id IS NULL) AND (source_message_id IS NULL))) NOT VALID;
ALTER TABLE chat.chats VALIDATE CONSTRAINT chats_topic_source_chk;

REVOKE INSERT ON chat.chats FROM authenticated;
DROP POLICY chats_insert_own ON chat.chats;
