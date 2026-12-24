-- Roll back 20261219188000_topic_source_not_system: chat.create_topic again takes a system line as a source and requires
-- one, chat.topic_source_state again answers 'gone' for a topic without a source, chats_topic_source_chk again requires
-- every topic's source message, and authenticated again may insert a chats row under chats_insert_own (restored as
-- before, checked by md5). Both functions are restored as installed before (pg_get_functiondef at dev 1f1668d7,
-- checked by md5), with their grants and comment. A topic opened without a source cannot satisfy the restored
-- constraint, so the rollback refuses while one exists: decide about those topics first. Run on that schema only.
BEGIN;
SET LOCAL lock_timeout = '5s';
-- It ALTERs chat.chats, which refuses pending trigger events of writes earlier in the transaction.
SET CONSTRAINTS ALL IMMEDIATE;
SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('gugu:foundation-install:v1', 0));
DO $order$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM gugu_install.releases WHERE version = '20261219188000_topic_source_not_system')
       OR EXISTS (SELECT 1 FROM gugu_install.releases WHERE version <> 'foundation-v1' AND version > '20261219188000_topic_source_not_system') THEN
        RAISE EXCEPTION '20261219188000_topic_source_not_system rollback requires its release and no later release';
    END IF;
    IF EXISTS (SELECT 1 FROM chat.chats WHERE kind = 'topic' AND source_message_id IS NULL) THEN
        RAISE EXCEPTION '20261219188000_topic_source_not_system rollback: % topic(s) have no source and would break chats_topic_source_chk',
            (SELECT count(*) FROM chat.chats WHERE kind = 'topic' AND source_message_id IS NULL);
    END IF;
END $order$;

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
           OR v_existing.source_message_id IS DISTINCT FROM p_source_message_id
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

    SELECT m.content, m.is_whisper, m.retracted_at, m.content_type, m.sender_user_id
      INTO v_source_content, v_source_is_whisper, v_source_retracted, v_source_content_type, v_source_author
    FROM chat.messages m
    WHERE m.id = p_source_message_id
      AND m.chat_id = p_source_chat_id
      AND m.deleted_at IS NULL;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'Source message % is not a live message of chat %',
            p_source_message_id, p_source_chat_id;
    END IF;

    -- 悄悄话开不出话题:话题对来源线全员可见,而它的名字截自来源消息 ⇒ 开一条就是公开那句话。
    IF COALESCE(v_source_is_whisper, false) THEN
        RAISE EXCEPTION 'A whisper cannot be the source of a topic';
    END IF;

    -- 撤回的消息同理:那句话已经被收回,❌ 不许借话题名把它重新贴到所有人眼前。
    IF v_source_retracted IS NOT NULL THEN
        RAISE EXCEPTION 'A retracted message cannot be the source of a topic';
    END IF;

    IF NOT chat.can_read_message(p_source_message_id, v_actor)
       AND NOT (v_owner_in_source AND chat.can_read_message(p_source_message_id, v_actor_owner)) THEN
        RAISE EXCEPTION 'Source message % is not readable by %', p_source_message_id, v_actor;
    END IF;

    v_name := NULLIF(trim(COALESCE(p_name, '')), '');
    -- 只有正文类消息值得截名:系统消息会开出一条叫「某某 开了话题:…」的话题,附件会开出
    -- 「[附件] 季度报表.xlsx (2.1 MB)」—— 都不像人起的名字。其余类型退回「话题」,用户自己改。
    IF v_name IS NULL AND COALESCE(v_source_content_type, 'text') = 'text' THEN
        v_name := chat.topic_name_from_message(v_source_content);
    END IF;
    v_name := COALESCE(v_name, '话题');

    -- @@@5856 hide_history 跟着来源线走。不带它 ⇒ 话题默认 false ⇒ 入列触发器给成员置的时间界是 NULL,
    -- 于是「被时间界挡住的人在话题里说一句话(说话即参与)就解锁全部历史」。
    -- 可见继承来源,那道界也得继承。来源线里本来没有界的人不受影响 —— 他们走 can_see_topic_message。
    INSERT INTO chat.chats (id, kind, name, creator_user_id, source_chat_id, source_message_id, hide_history)
    VALUES (v_chat_id, 'topic', v_name, v_actor, p_source_chat_id, p_source_message_id,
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

    IF COALESCE(v_actor_is_agent, false) THEN
        INSERT INTO chat.messages (id, chat_id, sender_user_id, content, content_type, client_message_id)
        VALUES (
            gen_random_uuid()::text,
            p_source_chat_id,
            v_actor,
            COALESCE(v_actor_name, 'Agent') || ' 开了话题:' || v_name,
            'system',
            'topic-opened:' || v_chat_id
        )
        ON CONFLICT (chat_id, client_message_id) WHERE client_message_id IS NOT NULL DO NOTHING;
    END IF;

    RETURN QUERY
    SELECT c.id, c.public_id, c.name, c.source_chat_id, c.source_message_id, c.creator_user_id
    FROM chat.chats c WHERE c.id = v_chat_id;
END;
$function$
;
REVOKE ALL ON FUNCTION chat.create_topic(text,text,text,text[],text,text) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION chat.create_topic(text,text,text,text[],text,text) TO authenticated, service_role;
COMMENT ON FUNCTION chat.create_topic(text,text,text,text[],text,text) IS 'Open a topic from an existing message, including source provenance and ordinary creator admission. A supplied topic id makes retries idempotent.';

CREATE OR REPLACE FUNCTION chat.topic_source_state(p_topic_chat_id text, p_as_user_id text DEFAULT NULL::text)
 RETURNS TABLE(state text, preview text)
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
    v_caller TEXT := (SELECT auth.uid()::text);
    v_actor TEXT;
    v_is_agent BOOLEAN;
    v_owner TEXT;
    v_source_chat TEXT;
    v_source_message TEXT;
    v_row RECORD;
BEGIN
    v_actor := COALESCE(NULLIF(trim(p_as_user_id), ''), v_caller);
    SELECT u.type = 'agent', u.owner_user_id INTO v_is_agent, v_owner
      FROM identity.users u WHERE u.id = v_actor;
    IF v_actor IS DISTINCT FROM v_caller AND NOT (COALESCE(v_is_agent, false) AND v_owner = v_caller) THEN
        RAISE EXCEPTION 'Not allowed to act as %', v_actor;
    END IF;

    SELECT c.source_chat_id, c.source_message_id INTO v_source_chat, v_source_message
      FROM chat.chats c
     WHERE c.id = p_topic_chat_id AND c.kind = 'topic';

    -- 看不见这条话题就什么都不回(与 chat_facts 同形:话题成员,或来源线成员)。
    IF v_source_chat IS NULL THEN
        RETURN;
    END IF;
    IF NOT (chat.is_chat_member(p_topic_chat_id, v_actor)
            OR chat.is_chat_member(p_topic_chat_id, v_caller)
            OR chat.is_chat_member(v_source_chat, v_actor)
            OR chat.is_chat_member(v_source_chat, v_caller)) THEN
        RETURN;
    END IF;

    SELECT m.chat_id, m.created_at, m.is_whisper, m.sender_user_id, m.to_user_ids, m.content, m.deleted_at, m.client_message_id
      INTO v_row
      FROM chat.messages m
     WHERE m.id = v_source_message;

    -- 真没了(行不在,或已删):溯源断了是一个可呈现的状态,如实说。
    IF v_source_message IS NULL OR v_row.chat_id IS NULL OR v_row.deleted_at IS NOT NULL THEN
        RETURN QUERY SELECT 'gone'::TEXT, NULL::TEXT;
        RETURN;
    END IF;

    IF (NOT COALESCE(v_is_agent, false) OR NOT chat_private.is_turn_failure(v_row.client_message_id)) AND chat.message_visible_to(
         v_row.chat_id, v_row.created_at, v_row.is_whisper, v_row.sender_user_id, v_row.to_user_ids, v_actor) THEN
        RETURN QUERY SELECT 'readable'::TEXT, left(COALESCE(v_row.content, ''), 280);
    ELSE
        -- 行还在,只是这个人读不到。❌ 不许说成「已被删除」—— 那与事实相反。
        RETURN QUERY SELECT 'unreadable'::TEXT, NULL::TEXT;
    END IF;
END;
$function$
;
REVOKE ALL ON FUNCTION chat.topic_source_state(text,text) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION chat.topic_source_state(text,text) TO authenticated, service_role;

DO $restored$
BEGIN
    IF md5(pg_get_functiondef('chat.create_topic(text,text,text,text[],text,text)'::regprocedure)) <> '93fabe0e6aa9ec9b0f90a454f0653f74'
       OR md5(pg_get_functiondef('chat.topic_source_state(text,text)'::regprocedure)) <> '6a78f408e988c678185ac4ecb905f6c9' THEN
        RAISE EXCEPTION 'rollback did not restore the predecessors of create_topic and topic_source_state';
    END IF;
END $restored$;

ALTER TABLE chat.chats DROP CONSTRAINT chats_topic_source_chk;
ALTER TABLE chat.chats ADD CONSTRAINT chats_topic_source_chk CHECK ((((kind = 'topic'::text) AND (source_chat_id IS NOT NULL) AND (source_message_id IS NOT NULL)) OR ((kind <> 'topic'::text) AND (source_chat_id IS NULL) AND (source_message_id IS NULL)))) NOT VALID;
ALTER TABLE chat.chats VALIDATE CONSTRAINT chats_topic_source_chk;

GRANT INSERT ON chat.chats TO authenticated;
CREATE POLICY chats_insert_own ON chat.chats FOR INSERT TO authenticated WITH CHECK (((creator_user_id = ( SELECT (auth.uid())::text AS uid)) AND (agent_flood_tuned_at IS NULL) AND ((kind <> 'topic'::text) OR ((source_chat_id IS NOT NULL) AND chat.is_member(source_chat_id) AND (( SELECT src.kind
   FROM chat.chats src
  WHERE (src.id = chats.source_chat_id)) <> 'topic'::text) AND (EXISTS ( SELECT 1
   FROM chat.messages m
  WHERE ((m.id = chats.source_message_id) AND (m.chat_id = chats.source_chat_id) AND (m.deleted_at IS NULL) AND (m.retracted_at IS NULL) AND (NOT m.is_whisper)))) AND chat.can_read_message(source_message_id, ( SELECT (auth.uid())::text AS uid))))));
DO $policy$
BEGIN
    IF (SELECT md5(with_check) FROM pg_policies WHERE schemaname = 'chat' AND tablename = 'chats' AND policyname = 'chats_insert_own')
       IS DISTINCT FROM '9e6287d802557cf15fbb3b4fd3450844' THEN
        RAISE EXCEPTION 'rollback did not restore chats_insert_own';
    END IF;
END $policy$;


DELETE FROM gugu_install.releases WHERE version = '20261219188000_topic_source_not_system';
NOTIFY pgrst, 'reload schema';
COMMIT;
