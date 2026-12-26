-- Opening a topic, deleting a message and settling a question card take the conversation's line before its rows.
--
-- One lock order for a conversation (gugu-dev#2284): its line, then its rows. A message insert takes the line and then
-- the chats row and the list head. chat.create_topic locked the source's chats row first (its chats insert runs
-- refuse_topic_under_archived_source) and chat.delete_message the list head first (maintain_list_head); each asked for the
-- line after that, so either could deadlock with a send in the same conversation. Both now take the line up front.
-- chat.settle_agent_question_card locked its message before the line, the order deletion had; it follows deletion.
-- Nothing else in the three changes.
--
-- Only function bodies change: installing this locks no table. Owner, grants and comments end up as they were.
-- Rollback: ops/rollback-line-first-topic-and-delete.sql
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

    PERFORM chat.lock_lines(ARRAY[p_source_chat_id]); -- @@@line-first: the line before the chats row (gugu-dev#2284)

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
        INSERT INTO chat.messages (id, chat_id, sender_user_id, content, content_type, client_message_id, to_user_ids)
        VALUES (
            gen_random_uuid()::text,
            p_source_chat_id,
            v_actor,
            COALESCE(v_actor_name, CASE WHEN v_actor_is_agent THEN 'Agent' ELSE '成员' END) || ' 开了话题:' || v_name,
            'system',
            'topic-opened:' || v_chat_id,
            '{}'
        )
        ON CONFLICT (chat_id, client_message_id) WHERE client_message_id IS NOT NULL DO NOTHING;
    END IF;

    RETURN QUERY
    SELECT c.id, c.public_id, c.name, c.source_chat_id, c.source_message_id, c.creator_user_id
    FROM chat.chats c WHERE c.id = v_chat_id;
END;
$function$;

CREATE OR REPLACE FUNCTION chat.delete_message(p_message_id text) RETURNS TABLE(chat_id text, globally_deleted boolean)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'chat', 'public'
    AS $$
DECLARE
    v_uid       TEXT := (SELECT auth.uid()::text);
    v_chat_id   TEXT;
    v_sender_id TEXT;
BEGIN
    SELECT m.chat_id, m.sender_user_id
    INTO v_chat_id, v_sender_id
    FROM chat.messages m
    WHERE m.id = p_message_id
      AND m.deleted_at IS NULL;

    IF v_chat_id IS NULL THEN
        RAISE EXCEPTION 'message not found: %', p_message_id;
    END IF;

    IF NOT chat.is_member(v_chat_id) THEN
        RAISE EXCEPTION 'not a member of chat: %', v_chat_id;
    END IF;

    PERFORM chat.lock_lines(ARRAY[v_chat_id]); -- @@@line-first: the line before the message and its chat's list head (gugu-dev#2284)

    IF v_sender_id = v_uid THEN
        UPDATE chat.messages
        SET
            deleted_at = now(),
            updated_at = now()
        WHERE id = p_message_id;
        PERFORM chat.recompute_chat_last_message(v_chat_id);
        RETURN QUERY SELECT v_chat_id, TRUE;
        RETURN;
    END IF;

    UPDATE chat.messages
    SET
        deleted_for_user_ids =
            CASE
                WHEN deleted_for_user_ids @> jsonb_build_array(v_uid) THEN deleted_for_user_ids
                ELSE deleted_for_user_ids || jsonb_build_array(v_uid)
            END,
        updated_at = now()
    WHERE id = p_message_id;

    RETURN QUERY SELECT v_chat_id, FALSE;
END;
$$;

CREATE OR REPLACE FUNCTION chat.settle_agent_question_card(p_message_id text, p_state text, p_answers jsonb DEFAULT NULL::jsonb) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $_$
DECLARE
  owner_id text := auth.uid()::text;
  room_id text;
  original chat.messages%ROWTYPE;
  card jsonb;
  settlement jsonb;
  answer jsonb;
  question jsonb;
  question_index integer;
  recipient text;
  original_body text;
BEGIN
  IF owner_id IS NULL THEN RAISE EXCEPTION 'authenticated owner required' USING ERRCODE = '42501'; END IF;
  IF p_state IS NULL OR p_state NOT IN ('answered', 'withdrawn', 'discuss') THEN
    RAISE EXCEPTION 'invalid question settlement' USING ERRCODE = '22023';
  END IF;
  IF p_state = 'answered' THEN
    IF p_answers IS NULL OR jsonb_typeof(p_answers) <> 'array' OR jsonb_array_length(p_answers) NOT BETWEEN 1 AND 3 THEN
      RAISE EXCEPTION 'complete question answers required' USING ERRCODE = '22023';
    END IF;
    FOR answer IN SELECT value FROM jsonb_array_elements(p_answers) LOOP
      IF jsonb_typeof(answer) <> 'object' OR jsonb_typeof(answer->'selected') IS DISTINCT FROM 'array'
        OR (answer ? 'other' AND jsonb_typeof(answer->'other') <> 'string')
        OR (answer ? 'skipped' AND answer->'skipped' <> 'true'::jsonb)
        OR EXISTS (SELECT 1 FROM jsonb_array_elements(answer->'selected') s WHERE jsonb_typeof(s.value) <> 'string')
        OR (answer->'skipped' = 'true'::jsonb AND (jsonb_array_length(answer->'selected') <> 0 OR btrim(COALESCE(answer->>'other','')) <> ''))
        OR answer - ARRAY['selected','other','skipped'] <> '{}'::jsonb THEN
        RAISE EXCEPTION 'invalid question answer' USING ERRCODE = '22023';
      END IF;
    END LOOP;
  ELSIF p_answers IS NOT NULL THEN
    RAISE EXCEPTION 'unanswered settlement cannot contain answers' USING ERRCODE = '22023';
  END IF;

  SELECT m.chat_id INTO room_id FROM chat.messages m WHERE m.id = p_message_id;
  IF room_id IS NULL THEN RAISE EXCEPTION 'question card unavailable' USING ERRCODE = '42501'; END IF;
  PERFORM chat.lock_lines(ARRAY[room_id]); -- @@@line-first: the line before the message, as deletion does (gugu-dev#2284)
  -- Settlement-only bodies never rewrite the chat row.
  SELECT * INTO original FROM chat.messages m WHERE m.id = p_message_id FOR UPDATE;
  IF original.id IS NULL OR original.content_type <> 'card' OR original.deleted_at IS NOT NULL OR original.retracted_at IS NOT NULL
    OR original.deleted_for_user_ids @> jsonb_build_array(owner_id)
    OR NOT EXISTS (SELECT 1 FROM identity.users a WHERE a.id = original.sender_user_id AND a.type = 'agent' AND a.owner_user_id = owner_id)
    OR NOT chat.message_visible_at(chat.history_floor(room_id,owner_id), original.created_at,original.is_whisper,original.sender_user_id,original.to_user_ids,owner_id) THEN
    RAISE EXCEPTION 'question card unavailable' USING ERRCODE = '42501';
  END IF;
  BEGIN card := original.content::jsonb;
  EXCEPTION WHEN invalid_text_representation THEN RAISE EXCEPTION 'question card unavailable' USING ERRCODE = '42501'; END;
  IF jsonb_typeof(card) IS DISTINCT FROM 'object' OR card->'v' IS DISTINCT FROM '1'::jsonb OR card->>'type' IS DISTINCT FROM 'question'
    OR jsonb_typeof(card->'text') IS DISTINCT FROM 'string' OR btrim(card->>'text') = ''
    OR card->>'ownerUserId' IS DISTINCT FROM owner_id OR card->>'questionId' IS DISTINCT FROM 'agent-question:' || p_message_id THEN
    RAISE EXCEPTION 'question card unavailable' USING ERRCODE = '42501';
  END IF;
  IF card ? 'settled' THEN
    IF card->'settled'->>'state' IS NULL OR card->'settled'->>'state' NOT IN ('answered','withdrawn','discuss') THEN
      RAISE EXCEPTION 'invalid stored question settlement' USING ERRCODE = '22023';
    END IF;
    RETURN card->'settled'; -- The first explicit result wins, including retries with a different proposed result.
  END IF;
  IF p_state = 'answered' AND jsonb_typeof(card->'questions') = 'array'
    AND jsonb_array_length(card->'questions') <> jsonb_array_length(p_answers) THEN
    RAISE EXCEPTION 'answer count differs from question count' USING ERRCODE = '22023';
  END IF;
  IF p_state = 'answered' AND jsonb_typeof(card->'questions') = 'array' THEN
    FOR question_index IN 0..jsonb_array_length(p_answers)-1 LOOP
      question := card->'questions'->question_index;
      answer := p_answers->question_index;
      IF jsonb_typeof(question->'options') IS DISTINCT FROM 'array' OR jsonb_typeof(question->'multiSelect') IS DISTINCT FROM 'boolean'
        OR (SELECT count(*) <> count(DISTINCT value) FROM jsonb_array_elements(answer->'selected'))
        OR EXISTS (SELECT 1 FROM jsonb_array_elements_text(answer->'selected') selected
          WHERE NOT EXISTS (SELECT 1 FROM jsonb_array_elements(question->'options') offered WHERE offered->>'optionId'=selected.value))
        OR (question->'multiSelect' = 'false'::jsonb AND jsonb_array_length(answer->'selected') > 1)
        OR (question->'multiSelect' = 'false'::jsonb AND answer->'skipped' IS DISTINCT FROM 'true'::jsonb
          AND jsonb_array_length(answer->'selected') = 0 AND btrim(COALESCE(answer->>'other','')) = '') THEN
        RAISE EXCEPTION 'answer differs from question' USING ERRCODE = '22023';
      END IF;
    END LOOP;
  END IF;
  settlement := jsonb_build_object('state',p_state,'at',clock_timestamp());
  IF p_state = 'answered' THEN settlement := settlement || jsonb_build_object('answers',p_answers); END IF;
  -- Append before the closing brace: preserve every original byte of the prefix, including legacy list previews.
  original_body := regexp_replace(original.content,'[[:space:]]+$','');
  UPDATE chat.messages SET content = left(original_body,length(original_body)-1) || ',"settled":' || settlement::text || '}'
    WHERE id = p_message_id;
  FOR recipient IN
    SELECT DISTINCT m.user_id FROM chat.active_members m WHERE m.chat_id = room_id
      AND NOT original.deleted_for_user_ids @> jsonb_build_array(m.user_id)
      AND chat.message_visible_at(chat.history_floor(room_id,m.user_id),original.created_at,original.is_whisper,original.sender_user_id,original.to_user_ids,m.user_id)
    ORDER BY m.user_id
  LOOP
    PERFORM chat.publish_user_revision(recipient,'chat_changed',jsonb_build_object('chat_id',room_id,'message_id',p_message_id),false);
  END LOOP;
  RETURN settlement;
END;
$_$;

-- Replacing a function closes it to clients (gg_revoke_public_execute_on_functions); the grants are given back.
GRANT EXECUTE ON FUNCTION chat.create_topic(text, text, text, text[], text, text) TO authenticated;
GRANT EXECUTE ON FUNCTION chat.delete_message(text) TO authenticated;
GRANT EXECUTE ON FUNCTION chat.settle_agent_question_card(text, text, jsonb) TO authenticated;
