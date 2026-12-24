-- Rollback of 20261220190000_bots_as_agents.sql to the state dev had with 20261220180000_cron_jobs_skip_during_install
-- installed: every function the release changed or dropped, as that database had it (pg_get_functiondef) with its
-- grants restated from its ACL, among them the five-argument chat.add_group_agent, chat_private.bot_api_message(text),
-- bot_api_message_brief(text) and the many-agents rule (chat.apply_agent_flood_rule, chat.enforce_agent_flood_passive);
-- the members' INSERT policy expression. The functions it added are dropped, and the bot_tokens columns it added
-- (origin, disabled_at) with them. Roll the bot-api edge function back with it: the function this release ships sends
-- mentions and message_thread_id, which the restored sendMessage ignores.
BEGIN;
SET LOCAL lock_timeout = '5s';
SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('gugu:foundation-install:v1', 0));
DO $order$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM gugu_install.releases WHERE version = '20261220190000_bots_as_agents')
       OR EXISTS (SELECT 1 FROM gugu_install.releases WHERE version <> 'foundation-v1' AND version > '20261220190000_bots_as_agents') THEN
        RAISE EXCEPTION '20261220190000_bots_as_agents rollback requires its release and no later release';
    END IF;
END $order$;

ALTER POLICY messages_insert_member ON chat.messages WITH CHECK (((chat.can_act_as(sender_user_id, chat_id) OR chat.can_speak_in_topic(chat_id, sender_user_id)) AND ((to_user_ids IS NULL) OR (array_length(to_user_ids, 1) IS NULL) OR (('*'::text = ANY (to_user_ids)) AND (EXISTS ( SELECT 1
   FROM chat.chats c
  WHERE ((c.id = messages.chat_id) AND (c.kind = ANY (ARRAY['group'::text, 'topic'::text])))))) OR (NOT (EXISTS ( SELECT 1
   FROM unnest(messages.to_user_ids) target(target_user_id)
  WHERE ((target.target_user_id <> '*'::text) AND (NOT chat.is_addressable_in(messages.chat_id, target.target_user_id)) AND (NOT chat_private.is_removed_agent_recipient(messages.chat_id, target.target_user_id)))))))));
DROP FUNCTION identity.my_bots();
DROP FUNCTION identity.set_bot_disabled(text, boolean);
DROP FUNCTION identity.set_bot_origin(text, text);
DROP FUNCTION identity.require_own_bot(text);
DROP FUNCTION identity.create_group_bot(text, text, text);
DROP FUNCTION identity.bot_origin(text);
DROP FUNCTION chat.group_bots(text);
DROP FUNCTION chat.message_insert_allowed(text, text, text[]);
DROP FUNCTION chat.add_group_agent(text, text, text, text, boolean, text);
DROP FUNCTION chat_private.bot_api_delete_webhook(text, text, jsonb);
DROP FUNCTION chat_private.bot_api_drop_pending(text, text);
DROP FUNCTION chat_private.bot_api_chats(text, text);
DROP FUNCTION chat_private.bot_api_message(jsonb, text);
DROP FUNCTION chat_private.bot_api_person(text, text, text, integer);
DROP FUNCTION chat.bot_may_sit(text, text);

CREATE OR REPLACE FUNCTION chat.group_add_denial(p_chat_id text, p_user_id text, p_actor_user_id text, p_take_seat boolean DEFAULT true, p_owner_consented boolean DEFAULT false)
 RETURNS text
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE v_chat chat.chats%ROWTYPE; v_target identity.users%ROWTYPE; v_actor identity.users%ROWTYPE;
    v_role TEXT; v_count INTEGER; v_related BOOLEAN;
BEGIN
  IF NOT identity.user_is_live(p_actor_user_id) THEN RETURN 'actor_not_member'; END IF;
  IF NOT identity.user_is_live(p_user_id) THEN RETURN 'user_removed'; END IF;
    IF p_actor_user_id IS NULL THEN RETURN 'not_authenticated'; END IF;
    SELECT * INTO v_chat FROM chat.chats WHERE id = p_chat_id;
    IF NOT FOUND OR v_chat.kind NOT IN ('group','topic') THEN RETURN 'not_a_group'; END IF;
    IF v_chat.status = 'archived' THEN RETURN 'group_archived'; END IF;
    SELECT * INTO v_target FROM identity.users WHERE id = p_user_id;
    IF NOT FOUND THEN RETURN 'user_not_found'; END IF;
    IF chat.is_chat_member(p_chat_id, p_user_id) THEN RETURN NULL; END IF;
    IF identity.is_bot(p_user_id) THEN
        IF NOT EXISTS (SELECT 1 FROM identity.bot_tokens t WHERE t.agent_user_id = p_user_id AND t.chat_id = p_chat_id) THEN
            RETURN 'bot_home_group_only';
        END IF;
        IF (SELECT count(*) FROM chat.active_members m WHERE m.chat_id = p_chat_id AND identity.is_bot(m.user_id)) >= 10 THEN
            RETURN 'bot_limit_reached';
        END IF;
    END IF;
    IF EXISTS (SELECT 1 FROM identity.users u WHERE u.id = p_user_id AND u.session_archived_at IS NOT NULL) THEN RETURN 'agent_archived'; END IF;
    SELECT * INTO v_actor FROM identity.users WHERE id = p_actor_user_id;
    IF NOT FOUND THEN RETURN 'actor_not_member'; END IF;
    IF v_chat.kind = 'topic' THEN
        IF NOT chat.is_chat_member(v_chat.source_chat_id, p_actor_user_id) THEN RETURN 'actor_not_member'; END IF;
        IF NOT chat.is_chat_member(v_chat.source_chat_id, p_user_id) THEN RETURN 'not_in_source_line'; END IF;
        RETURN NULL;
    END IF;
    SELECT role INTO v_role FROM chat.active_members WHERE chat_id = p_chat_id AND user_id = p_actor_user_id;
    v_related := chat.group_related(p_actor_user_id, p_user_id);
    IF v_role IS NULL THEN
        IF p_user_id = p_actor_user_id AND v_chat.creator_user_id = p_actor_user_id
           AND NOT EXISTS (SELECT 1 FROM chat.active_members WHERE chat_id = p_chat_id) THEN
            v_role := 'owner'; -- the creator's initial seat
        ELSIF v_actor.type = 'agent' AND v_target.type = 'agent' AND v_related
           AND chat.is_chat_member(p_chat_id, v_actor.owner_user_id) THEN
            v_role := 'member'; -- enrollment consent is not the owner's admin role
        ELSE RETURN 'actor_not_member'; END IF;
    END IF;
    IF v_target.type = 'agent' AND NOT v_related AND NOT COALESCE(p_owner_consented,false) THEN
        RETURN 'agent_not_owned'; END IF;
    IF v_role NOT IN ('owner','admin') THEN
        IF v_target.type = 'agent' AND v_chat.agent_join_approval THEN RETURN 'agent_join_requires_manager';
        ELSIF v_target.type <> 'agent' AND NOT v_related AND NOT v_chat.allow_member_invite THEN
            RETURN 'member_invite_disabled'; END IF;
    END IF;
    IF p_take_seat THEN
        SELECT count(*) INTO v_count FROM chat.active_members m JOIN identity.users u ON u.id = m.user_id WHERE m.chat_id = p_chat_id AND u.session_archived_at IS NULL;
        IF v_count >= v_chat.max_members THEN RETURN 'member_limit_reached'; END IF;
    END IF;
    RETURN NULL;
END;
$function$;
REVOKE ALL ON FUNCTION chat.group_add_denial(text,text,text,boolean,boolean) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION chat.group_add_denial(text,text,text,boolean,boolean) TO service_role;

CREATE OR REPLACE FUNCTION chat.insert_group_member(p_chat_id text, p_user_id text, p_listen_mode text DEFAULT 'active'::text, p_announce boolean DEFAULT true)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE v_joined BOOLEAN; v_message_id TEXT;
BEGIN
    -- 已经在群里的不动:他现在的档位是群主或 agent 主人定的;也不再发一行提示。
    v_joined := false;
    IF NOT EXISTS (SELECT 1 FROM chat.active_members m WHERE m.chat_id = p_chat_id AND m.user_id = p_user_id) THEN
        INSERT INTO chat.chat_members(chat_id, user_id, role, listen_mode)
        VALUES (p_chat_id, p_user_id, 'member', CASE WHEN identity.is_bot(p_user_id) THEN 'passive' ELSE p_listen_mode END)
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
$function$;
REVOKE ALL ON FUNCTION chat.insert_group_member(text,text,text,boolean) FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION chat.add_group_agent(p_chat_id text, p_agent_user_id text, p_message text, p_as_user_id text, p_as_task boolean DEFAULT false)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
    v_actor TEXT := chat.require_group_actor(p_as_user_id);
    v_denial TEXT;
    v_request TEXT;
    v_source TEXT;
    v_result JSONB;
BEGIN
    IF NOT EXISTS (SELECT 1 FROM identity.users WHERE id = p_agent_user_id AND type = 'agent'
                   AND owner_user_id = auth.uid()::text) THEN RAISE EXCEPTION 'agent_not_owned'; END IF;
    SELECT c.source_chat_id INTO v_source FROM chat.chats c WHERE c.id = p_chat_id AND c.kind = 'topic';
    IF v_source IS NOT NULL AND NOT chat.is_chat_member(v_source, p_agent_user_id) THEN
        -- The same normal admission, approval and capacity rules apply first.
        v_result := chat.add_group_agent(v_source, p_agent_user_id, p_message, v_actor, p_as_task);
        IF v_result->>'status' NOT IN ('joined','already_member') THEN RETURN v_result; END IF;
    END IF;
    PERFORM chat.lock_lines(ARRAY[p_chat_id]); -- @@@line-first: the line before the chats row
    PERFORM 1 FROM chat.chats WHERE id = p_chat_id FOR UPDATE;
    v_denial := chat.group_add_denial(p_chat_id, p_agent_user_id, v_actor);
    IF v_denial = 'agent_join_requires_manager' THEN
        v_request := chat.queue_agent_join_request(p_chat_id, p_agent_user_id, v_actor, p_message);
        RETURN jsonb_build_object('status', 'pending_approval', 'request_id', v_request, 'chat_id', p_chat_id);
    END IF;
    IF v_denial IS NOT NULL THEN RAISE EXCEPTION '%', v_denial; END IF;
    IF chat.is_chat_member(p_chat_id, p_agent_user_id) THEN
        RETURN jsonb_build_object('status', 'already_member', 'chat_id', p_chat_id);
    END IF;
    PERFORM chat.insert_group_member(p_chat_id, p_agent_user_id, 'active', NOT p_as_task);
    RETURN jsonb_build_object('status', 'joined', 'chat_id', p_chat_id);
END;
$function$;
REVOKE ALL ON FUNCTION chat.add_group_agent(text,text,text,text,boolean) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION chat.add_group_agent(text,text,text,text,boolean) TO authenticated, service_role;

CREATE OR REPLACE FUNCTION identity.create_group_bot(p_chat_id text, p_display_name text)
 RETURNS TABLE(agent_user_id text, gugu_number integer, token text)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
    v_owner text := (SELECT auth.uid()::text);
    v_name text := btrim(COALESCE(p_display_name, ''));
    v_bot text := gen_random_uuid()::text;
    v_denial text;
    v_token text;
BEGIN
    IF v_owner IS NULL THEN RAISE EXCEPTION 'not authenticated' USING ERRCODE = '42501'; END IF;
    IF v_name = '' OR char_length(v_name) > 64 THEN
        RAISE EXCEPTION 'a bot needs a name of 1 to 64 characters' USING ERRCODE = '22023';
    END IF;
    IF NOT EXISTS (SELECT 1 FROM chat.chats c WHERE c.id = p_chat_id AND c.kind = 'group') THEN
        RAISE EXCEPTION 'bots are created in a group' USING ERRCODE = '22023', HINT = 'not_a_group';
    END IF;
    -- The same locks chat.add_group_agent takes, so the bot count below is not raced by adding a bot back.
    PERFORM chat.lock_lines(ARRAY[p_chat_id]); -- @@@line-first: the line before the chats row
    PERFORM 1 FROM chat.chats WHERE id = p_chat_id FOR UPDATE;

    INSERT INTO identity.users (id, type, display_name, owner_user_id, mycel_id)
    VALUES (v_bot, 'agent', v_name, v_owner, nextval('identity.mycel_id_seq'));
    v_token := identity.mint_bot_token(v_bot, p_chat_id);
    v_denial := chat.group_add_denial(p_chat_id, v_bot, v_owner);
    IF v_denial IS NOT NULL THEN
        RAISE EXCEPTION 'cannot add the bot to this group: %', v_denial USING ERRCODE = '42501', HINT = v_denial;
    END IF;
    INSERT INTO chat.chat_members (chat_id, user_id, role, listen_mode) VALUES (p_chat_id, v_bot, 'member', 'passive');
    -- The same notice every new agent gives the installed extensions (20261217100000_principal_hooks).
    PERFORM hooks.agent_born(v_bot, p_chat_id);

    RETURN QUERY SELECT v_bot, u.gugu_number, v_token FROM identity.users u WHERE u.id = v_bot;
END;
$function$;
REVOKE ALL ON FUNCTION identity.create_group_bot(text,text) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION identity.create_group_bot(text,text) TO authenticated;

CREATE OR REPLACE FUNCTION chat.bot_seat_home_only()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
BEGIN
    IF NOT identity.is_bot(NEW.user_id)
       OR EXISTS (SELECT 1 FROM identity.bot_tokens t WHERE t.agent_user_id = NEW.user_id AND t.chat_id = NEW.chat_id) THEN
        RETURN NEW;
    END IF;
    IF EXISTS (SELECT 1 FROM chat.chats c WHERE c.id = NEW.chat_id AND c.kind = 'topic') THEN RETURN NULL; END IF;
    RAISE EXCEPTION 'bot_home_group_only' USING ERRCODE = '42501';
END;
$function$;
REVOKE ALL ON FUNCTION chat.bot_seat_home_only() FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION chat.record_message_agent_wakes()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog'
AS $function$
DECLARE recipient record; recipients jsonb; reply_target text; sender_is_agent boolean;
BEGIN
  PERFORM chat.record_message_calls(ARRAY[NEW.id]);
  IF NEW.deleted_at IS NOT NULL OR chat_private.message_never_wakes(NEW.content_type, NEW.reply_to_message_id, NEW.client_message_id) THEN RETURN NEW; END IF;
  reply_target := chat.message_reply_routing_target(NEW.reply_to_message_id);
  sender_is_agent := EXISTS(SELECT 1 FROM identity.users s WHERE s.id = NEW.sender_user_id AND s.type = 'agent');
  SELECT COALESCE(jsonb_agg(jsonb_build_object('id', u.id, 'archived',
    u.session_archived_at IS NOT NULL OR EXISTS (
      SELECT 1 FROM identity.agent_session_archive_intervals i
      WHERE i.agent_user_id = u.id AND NEW.created_at >= i.archived_at
        AND (i.restored_at IS NULL OR NEW.created_at < i.restored_at)
    ))), '[]'::jsonb)
    INTO recipients FROM chat.chats c
    JOIN chat.live_identity_members cm ON cm.chat_id = c.id AND (chat_private.member_seat_visible(c.id, cm.user_id)
      OR cm.user_id = ANY(COALESCE(NEW.to_user_ids, ARRAY[]::text[])) OR cm.user_id = reply_target)
    JOIN identity.users u ON u.id = cm.user_id AND u.type = 'agent'
    WHERE c.id = NEW.chat_id AND NOT (identity.is_bot(NEW.sender_user_id) AND identity.is_bot(cm.user_id))
      AND chat.message_wakes_agent(cm.user_id, cm.listen_mode,
      cm.notification_level, c.kind, COALESCE(NEW.sender_user_id, 'webhook:' || NEW.via_webhook::text), sender_is_agent,
      NEW.sender_user_id = c.creator_user_id, NEW.to_user_ids, NEW.is_whisper, reply_target, NEW.client_message_id)
    ;
  FOR recipient IN SELECT * FROM jsonb_to_recordset(recipients) AS r(id text, archived boolean)
  LOOP
    IF NOT recipient.archived THEN
      INSERT INTO chat.message_agent_wakes(message_id, agent_user_id) VALUES(NEW.id, recipient.id) ON CONFLICT DO NOTHING;
    ELSE
      INSERT INTO chat.message_agent_delivery_blocks(message_id, agent_user_id) VALUES(NEW.id, recipient.id) ON CONFLICT DO NOTHING;
    END IF;
  END LOOP;
  RETURN NEW;
END;
$function$;
REVOKE ALL ON FUNCTION chat.record_message_agent_wakes() FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION chat.apply_agent_flood_rule(p_chat_id text, p_joined_user_id text DEFAULT NULL::text)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'chat', 'identity', 'public', 'pg_catalog'
AS $function$
DECLARE
    v_kind TEXT;
    v_tuned TIMESTAMPTZ;
    v_threshold INTEGER;
    v_agent_count INTEGER;
    v_changed JSONB;
    v_where TEXT;
    v_message_id TEXT := gen_random_uuid()::text;
BEGIN
    PERFORM chat.lock_lines(ARRAY[p_chat_id]); -- @@@line-first: the line before the chats row
    SELECT c.kind, c.agent_flood_tuned_at INTO v_kind, v_tuned
    FROM chat.chats c WHERE c.id = p_chat_id FOR NO KEY UPDATE;

    -- 群和话题都算。单聊没有「一群 agent 抢答」这回事(就俩人),所以不进来。
    IF v_kind IS NULL OR v_kind NOT IN ('group', 'topic') THEN
        RETURN;
    END IF;

    IF v_tuned IS NOT NULL THEN
        -- 这条线已经在规矩里了。规矩管的是这条线,不是过线那一秒在场的那几个 ⇒ 后来的人照办。
        -- ❌ 只管刚进来的这一个,不重扫全场:用户手动调回 active 的那几个是他的决定。
        IF p_joined_user_id IS NOT NULL THEN
            PERFORM chat.enforce_agent_flood_passive(p_chat_id, ARRAY[p_joined_user_id]);
        END IF;
        RETURN;
    END IF;

    v_threshold := chat.agent_flood_threshold_for(p_chat_id);
    IF v_threshold IS NULL THEN
        RETURN;
    END IF;

    SELECT count(*) INTO v_agent_count
    FROM chat.active_members cm
    JOIN identity.users u ON u.id = cm.user_id AND u.type = 'agent'
    WHERE cm.chat_id = p_chat_id;

    IF v_agent_count <= v_threshold THEN
        RETURN;
    END IF;

    -- 台账只记真的会被改动的那几个(已经是 passive 的不算「改了」)。
    -- ❌ 这份名单**不进正文** —— 它的用途是「一键全撤」时照着还原。
    SELECT COALESCE(jsonb_agg(jsonb_build_object(
        'user_id', cm.user_id,
        'previous_listen_mode', cm.listen_mode
    ) ORDER BY cm.user_id), '[]'::jsonb)
    INTO v_changed
    FROM chat.active_members cm
    JOIN identity.users u ON u.id = cm.user_id AND u.type = 'agent'
    WHERE cm.chat_id = p_chat_id
      AND cm.listen_mode <> 'passive';

    -- 闸门无论如何都落:哪怕这次一个都不用改,这条线也不该再被自动**重扫**第二次。
    UPDATE chat.chats SET agent_flood_tuned_at = now() WHERE id = p_chat_id;

    IF jsonb_array_length(v_changed) = 0 THEN
        RETURN;
    END IF;

    v_where := CASE WHEN v_kind = 'topic' THEN '这条话题' ELSE '这个群' END;

    INSERT INTO chat.messages (id, chat_id, sender_user_id, content, content_type, client_message_id)
    VALUES (
        v_message_id,
        p_chat_id,
        NULL,
        v_where || '里 agent 较多,已把它们都转为被动模式,@ 它们才会回。',
        'system',
        'agent-flood:' || v_message_id
    );

    -- The message trigger snapshots the pre-transition mode. Both writes become visible
    -- together at commit; readers never have to race the subsequent mode update.
    UPDATE chat.chat_members cm
    SET listen_mode = 'passive', updated_at = now()
    WHERE cm.chat_id = p_chat_id
      AND cm.listen_mode <> 'passive'
      AND EXISTS (SELECT 1 FROM identity.users u WHERE u.id = cm.user_id AND u.type = 'agent');

    INSERT INTO chat.agent_flood_adjustments (chat_id, message_id, changed, agent_count)
    VALUES (p_chat_id, v_message_id, v_changed, v_agent_count);
END;
$function$;
REVOKE ALL ON FUNCTION chat.apply_agent_flood_rule(text,text) FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION chat.enforce_agent_flood_passive(p_chat_id text, p_user_ids text[] DEFAULT NULL::text[])
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'chat', 'identity', 'public', 'pg_catalog'
AS $function$
DECLARE
    v_kind TEXT;
    v_tuned TIMESTAMPTZ;
    v_threshold INTEGER;
    v_agent_count INTEGER;
    v_live_id TEXT;
    v_live_undone BOOLEAN;
    v_changed JSONB;
    v_where TEXT;
    v_message_id TEXT := gen_random_uuid()::text;
BEGIN
    SELECT c.kind, c.agent_flood_tuned_at INTO v_kind, v_tuned
    FROM chat.chats c WHERE c.id = p_chat_id FOR NO KEY UPDATE;

    -- 闸门没落过 = 这条线还没进过这个规矩,该走的是「第一次过线」那条路,不是这里。
    IF v_kind IS NULL OR v_kind NOT IN ('group', 'topic') OR v_tuned IS NULL THEN
        RETURN;
    END IF;

    SELECT a.id, a.undone_at IS NOT NULL
    INTO v_live_id, v_live_undone
    FROM chat.agent_flood_adjustments a
    WHERE a.chat_id = p_chat_id
    ORDER BY a.created_at DESC
    LIMIT 1;

    -- 撤回过 ⇒ 用户明确说了不要,这条线的规矩就不作数了(❌ 不许借「后来的人」把它偷偷装回去)。
    IF COALESCE(v_live_undone, FALSE) THEN
        RETURN;
    END IF;

    v_threshold := chat.agent_flood_threshold_for(p_chat_id);
    IF v_threshold IS NULL THEN
        RETURN;
    END IF;

    SELECT count(*) INTO v_agent_count
    FROM chat.active_members cm
    JOIN identity.users u ON u.id = cm.user_id AND u.type = 'agent'
    WHERE cm.chat_id = p_chat_id;

    -- 人走光了、现在根本没过线,就没有理由再压谁的档位。
    IF v_agent_count <= v_threshold THEN
        RETURN;
    END IF;

    SELECT COALESCE(jsonb_agg(jsonb_build_object(
        'user_id', cm.user_id,
        'previous_listen_mode', cm.listen_mode
    ) ORDER BY cm.user_id), '[]'::jsonb)
    INTO v_changed
    FROM chat.active_members cm
    JOIN identity.users u ON u.id = cm.user_id AND u.type = 'agent'
    WHERE cm.chat_id = p_chat_id
      AND cm.listen_mode <> 'passive'
      AND (p_user_ids IS NULL OR cm.user_id = ANY (p_user_ids));

    IF jsonb_array_length(v_changed) = 0 THEN
        RETURN;
    END IF;

    -- Late joiners remain folded into the existing adjustment without a new notice.
    -- Only a genuinely new notice captures the event-time listening state.
    IF v_live_id IS NULL THEN
        v_where := CASE WHEN v_kind = 'topic' THEN '这条话题' ELSE '这个群' END;
        INSERT INTO chat.messages (id, chat_id, sender_user_id, content, content_type, client_message_id)
        VALUES (
            v_message_id,
            p_chat_id,
            NULL,
            v_where || '里 agent 较多,已把它们都转为被动模式,@ 它们才会回。',
            'system',
            'agent-flood:' || v_message_id
        );
    END IF;

    UPDATE chat.chat_members cm
    SET listen_mode = 'passive', updated_at = now()
    WHERE cm.chat_id = p_chat_id
      AND cm.listen_mode <> 'passive'
      AND (p_user_ids IS NULL OR cm.user_id = ANY (p_user_ids))
      AND EXISTS (SELECT 1 FROM identity.users u WHERE u.id = cm.user_id AND u.type = 'agent');

    IF v_live_id IS NOT NULL THEN
        -- 并进屏幕上那条调整,❌ 不发第二条系统消息:规矩已经在那儿说过一遍了,
        -- 每进一个 agent 再说一遍就是刷屏。并进去的代价是「全部撤回」必须连它一起还原 —— 这正是要的。
        UPDATE chat.agent_flood_adjustments
        SET changed = changed || v_changed
        WHERE id = v_live_id;
        RETURN;
    END IF;

    INSERT INTO chat.agent_flood_adjustments (chat_id, message_id, changed, agent_count)
    VALUES (p_chat_id, v_message_id, v_changed, v_agent_count);
END;
$function$;
REVOKE ALL ON FUNCTION chat.enforce_agent_flood_passive(text,text[]) FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION chat_private.bot_api_message_brief(p_message_id text)
 RETURNS jsonb
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
  SELECT jsonb_build_object(
      'message_id', m.seq, 'date', floor(extract(epoch FROM m.created_at))::bigint,
      'chat', jsonb_build_object('id', c.public_id, 'kind', c.kind, 'title', c.name),
      'from', jsonb_build_object('id', chat_private.bot_api_user_id(m.sender_user_id), 'type', su.type,
                                 'name', COALESCE(su.display_name, ''), 'is_bot', identity.is_bot(m.sender_user_id)),
      'content', m.content, 'content_type', m.content_type)
    FROM chat.messages m JOIN chat.chats c ON c.id = m.chat_id
    LEFT JOIN identity.users su ON su.id = m.sender_user_id
   WHERE m.id = p_message_id
$function$;
REVOKE ALL ON FUNCTION chat_private.bot_api_message_brief(text) FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION chat_private.bot_api_message(p_message_id text)
 RETURNS jsonb
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
  SELECT jsonb_build_object(
      'update_id', m.ingest_seq, 'message_id', m.seq, 'date', floor(extract(epoch FROM m.created_at))::bigint,
      'chat', jsonb_build_object('id', c.public_id, 'kind', c.kind, 'title', c.name),
      'from', jsonb_build_object('id', chat_private.bot_api_user_id(m.sender_user_id), 'type', su.type,
                                 'name', COALESCE(su.display_name, ''), 'is_bot', identity.is_bot(m.sender_user_id)),
      'content', m.content, 'content_type', m.content_type,
      'mentions', COALESCE((SELECT jsonb_agg(jsonb_build_object('id', chat_private.bot_api_user_id(t.id),
                      'name', COALESCE(t.display_name, ''), 'type', t.type, 'is_bot', identity.is_bot(t.id)))
                    FROM identity.users t WHERE t.id = ANY (COALESCE(m.to_user_ids, '{}'))), '[]'),
      'reply_to', (SELECT chat_private.bot_api_message_brief(r.id) FROM chat.messages r
                    WHERE r.id = m.reply_to_message_id AND r.deleted_at IS NULL),
      -- A file's file_id is the id of the message that carries it: getFile accepts only messages handed to the bot.
      -- file_unique_id is the content's sha256, as getFile answers it (chat.file_resolve_as reads the same blob).
      'file', CASE WHEN b.id IS NOT NULL THEN jsonb_build_object(
                  'file_id', m.id, 'file_unique_id', b.sha256, 'file_size', b.size_bytes, 'mime_type', b.content_type,
                  'file_name', chat.attachment_envelope_name(m.content, b.size_bytes, b.content_type)) END)
    FROM chat.messages m JOIN chat.chats c ON c.id = m.chat_id
    LEFT JOIN identity.users su ON su.id = m.sender_user_id
    -- A message's bytes: pinned on the message (file_blob_id), else its file in the folder (file_item_id), as
    -- chat.file_urls_as reads them.
    LEFT JOIN chat.workspace_items w ON w.id = m.file_item_id
    LEFT JOIN chat.file_blobs b ON b.id = COALESCE(m.file_blob_id, w.blob_id)
   WHERE m.id = p_message_id
$function$;
REVOKE ALL ON FUNCTION chat_private.bot_api_message(text) FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION chat_private.bot_api_get_updates(p_bot text, p_home text, p_args jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
    v_poll chat.bot_polls%ROWTYPE;
    v_polled boolean;
    v_offset bigint;
    v_limit integer;
    v_after bigint;
    v_ids text[] := '{}';
    v_wait integer;
BEGIN
    IF COALESCE(p_args->>'offset', '') !~ '^(-?[0-9]{1,18})?$' OR COALESCE(p_args->>'limit', '') !~ '^([0-9]{1,9})?$' THEN
        RETURN chat_private.bot_api_error(400, 'Bad Request: offset and limit must be integers');
    END IF;
    v_offset := NULLIF(p_args->>'offset', '')::bigint;
    v_limit := LEAST(GREATEST(COALESCE(NULLIF(p_args->>'limit', '')::integer, 100), 1), 100);

    SELECT * INTO v_poll FROM chat.bot_polls p WHERE p.agent_user_id = p_bot FOR UPDATE;
    v_polled := FOUND;
    IF v_polled AND v_poll.polled_at > now() - interval '30 seconds' THEN
        v_wait := GREATEST(1, ceil(extract(epoch FROM v_poll.polled_at + interval '30 seconds' - now()))::integer);
        RETURN chat_private.bot_api_error(429, 'Too Many Requests: retry after ' || v_wait, v_wait);
    END IF;

    -- Confirm what the last call returned below the offset: the same read receipt a host writes for what it took.
    IF v_polled AND v_offset > 0 THEN
        PERFORM identity.mark_read_on_deliver(m.chat_id, m.id, p_bot)
           FROM chat.messages m WHERE m.id = ANY (v_poll.returned) AND m.ingest_seq < v_offset;
    END IF;

    IF p_home IS NOT NULL THEN
        SELECT m.seq INTO v_after FROM chat.messages m
         WHERE m.chat_id = p_home AND m.created_at <= now() - interval '24 hours'
         ORDER BY m.created_at DESC LIMIT 1;
        SELECT COALESCE(array_agg(m.id ORDER BY m.ingest_seq), '{}') INTO v_ids
          FROM identity.pull_agent_inbox_v2(p_bot, p_home, v_after, v_limit) p
          JOIN chat.messages m ON m.id = p.id;
    END IF;

    INSERT INTO chat.bot_polls (agent_user_id, polled_at, returned) VALUES (p_bot, now(), v_ids)
    ON CONFLICT (agent_user_id) DO UPDATE SET polled_at = EXCLUDED.polled_at, returned = EXCLUDED.returned;
    RETURN jsonb_build_object('ok', true, 'result', COALESCE(
        (SELECT jsonb_agg(chat_private.bot_api_message(t.id) ORDER BY t.ord) FROM unnest(v_ids) WITH ORDINALITY AS t(id, ord)),
        '[]'::jsonb));
END;
$function$;
REVOKE ALL ON FUNCTION chat_private.bot_api_get_updates(text,text,jsonb) FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION chat_private.bot_api_send_message(p_bot text, p_args jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
    v_chat chat.chats%ROWTYPE;
    v_text text := p_args->>'text';
    v_reply text;
    v_count integer;
    v_oldest timestamptz;
    v_wait integer;
    v_id text := gen_random_uuid()::text;
BEGIN
    IF COALESCE(p_args->>'chat_id', '') !~ '^[0-9]{1,9}$' THEN
        RETURN chat_private.bot_api_error(400, 'Bad Request: chat not found');
    END IF;
    SELECT * INTO v_chat FROM chat.chats c WHERE c.public_id = (p_args->>'chat_id')::integer AND c.status = 'active';
    IF NOT FOUND THEN RETURN chat_private.bot_api_error(400, 'Bad Request: chat not found'); END IF;
    IF NOT EXISTS (SELECT 1 FROM chat.active_members m WHERE m.chat_id = v_chat.id AND m.user_id = p_bot) THEN
        RETURN chat_private.bot_api_error(403, 'Forbidden: bot is not a member of the group chat');
    END IF;
    IF v_text IS NULL OR btrim(v_text) = '' THEN
        RETURN chat_private.bot_api_error(400, 'Bad Request: message text is empty');
    END IF;
    IF char_length(v_text) > 4096 THEN RETURN chat_private.bot_api_error(400, 'Bad Request: message is too long'); END IF;
    IF COALESCE(p_args->>'reply_to_message_id', '') <> '' THEN
        IF p_args->>'reply_to_message_id' !~ '^[0-9]{1,18}$' THEN
            RETURN chat_private.bot_api_error(400, 'Bad Request: message to be replied not found');
        END IF;
        SELECT m.id INTO v_reply FROM chat.messages m
         WHERE m.chat_id = v_chat.id AND m.seq = (p_args->>'reply_to_message_id')::bigint AND m.deleted_at IS NULL;
        IF NOT FOUND THEN RETURN chat_private.bot_api_error(400, 'Bad Request: message to be replied not found'); END IF;
    END IF;

    PERFORM pg_advisory_xact_lock(hashtextextended('chat.bot_api.send:' || p_bot || ':' || v_chat.id, 0));
    SELECT count(*), min(m.created_at) INTO v_count, v_oldest FROM chat.messages m
     WHERE m.chat_id = v_chat.id AND m.created_at > now() - interval '1 minute' AND m.sender_user_id = p_bot;
    IF v_count >= 20 THEN
        v_wait := GREATEST(1, ceil(extract(epoch FROM v_oldest + interval '1 minute' - now()))::integer);
        RETURN chat_private.bot_api_error(429, 'Too Many Requests: retry after ' || v_wait, v_wait);
    END IF;

    INSERT INTO chat.messages (id, chat_id, sender_user_id, content, content_type, reply_to_message_id)
    VALUES (v_id, v_chat.id, p_bot, v_text, 'text', v_reply);
    RETURN jsonb_build_object('ok', true, 'result', chat_private.bot_api_message(v_id));
END;
$function$;
REVOKE ALL ON FUNCTION chat_private.bot_api_send_message(text,jsonb) FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION chat_private.bot_api_file(p_bot text, p_args jsonb, p_storage boolean)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
    v_message text := p_args->>'file_id';
    v_file jsonb;
BEGIN
    IF v_message IS NULL OR NOT EXISTS (SELECT 1 FROM chat.message_agent_wakes w
                                        WHERE w.message_id = v_message AND w.agent_user_id = p_bot) THEN
        RETURN chat_private.bot_api_error(400, 'Bad Request: invalid file_id');
    END IF;
    -- A file_id is the message, and the file is the message's as any member reads it: one reference,
    -- {message_id}, resolved by chat.file_resolve_as (the bytes the message pins, or its folder file).
    IF p_storage THEN
        -- The bytes go out as any member's download does: one transfer the download budget counts, made ready here
        -- as the bot; bot-api signs it as the attachments function does (signTransferDownload). 'oss' is a logical
        -- bucket, the attachments store, never a Storage bucket of that name.
        v_file := chat.file_transfer_download_as(jsonb_build_object('message_id', v_message), p_bot, gen_random_uuid());
        -- Not 'ready' is 404 whatever the status: a bot has no way to ask a device to upload ('pending') or to read a
        -- live document's text, and a gone, denied or expired copy has no bytes for it. A budget or transfer refusal
        -- is raised with the member's HINT, which bot-api answers as attachments does (refusalFromDb).
        IF v_file->>'status' IS DISTINCT FROM 'ready' THEN RETURN chat_private.bot_api_error(404, 'Not Found'); END IF;
        -- Raised, so the transfer just reserved is rolled back with the call: an oversized file costs no budget.
        IF (v_file->>'size_bytes')::bigint > 20 * 1024 * 1024 THEN
            RAISE EXCEPTION 'A bot downloads files of at most 20 MB' USING HINT = 'file_transfer_too_large', DETAIL = (20 * 1024 * 1024)::text;
        END IF;
        RETURN jsonb_build_object('ok', true, 'result', v_file);
    END IF;
    v_file := chat.file_resolve_as(jsonb_build_object('message_id', v_message), p_bot);
    IF v_file->>'status' IS DISTINCT FROM 'ready' THEN RETURN chat_private.bot_api_error(400, 'Bad Request: invalid file_id'); END IF;
    IF (v_file->>'size_bytes')::bigint > 20 * 1024 * 1024 THEN
        RETURN chat_private.bot_api_error(400, 'Bad Request: file is too big');
    END IF;
    -- file_unique_id is the content's: the same file for every bot, over time, as Telegram's is.
    RETURN jsonb_build_object('ok', true, 'result', jsonb_build_object('file_id', v_message,
        'file_unique_id', v_file->>'sha256', 'file_size', (v_file->>'size_bytes')::bigint,
        'file_path', v_message || '/' || COALESCE(v_file->>'file_name', 'file')));
END;
$function$;
REVOKE ALL ON FUNCTION chat_private.bot_api_file(text,jsonb,boolean) FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION chat.bot_api_call(p_token text, p_method text, p_args jsonb DEFAULT '{}'::jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
    v_bot text;
    v_home text;
    v_result jsonb;
    claims text := current_setting('request.jwt.claims', true);
    sub text := current_setting('request.jwt.claim.sub', true);
BEGIN
    SELECT t.agent_user_id, t.chat_id INTO v_bot, v_home
      FROM identity.bot_tokens t
      JOIN identity.users u ON u.id = t.agent_user_id AND u.removed_at IS NULL
     WHERE t.token_hash = encode(extensions.digest(COALESCE(p_token, ''), 'sha256'), 'hex');
    IF v_bot IS NULL THEN RETURN chat_private.bot_api_error(401, 'Unauthorized'); END IF;
    -- Its home group, while it has a seat there; removed, it reads nothing (getUpdates answers []).
    IF NOT EXISTS (SELECT 1 FROM chat.active_members m WHERE m.chat_id = v_home AND m.user_id = v_bot) THEN v_home := NULL; END IF;

    PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', v_bot, 'role', 'authenticated')::text, true);
    PERFORM set_config('request.jwt.claim.sub', v_bot, true);
    v_result := CASE lower(COALESCE(p_method, ''))
        WHEN 'getme' THEN chat_private.bot_api_get_me(v_bot, v_home)
        WHEN 'getupdates' THEN chat_private.bot_api_get_updates(v_bot, v_home, COALESCE(p_args, '{}'::jsonb))
        WHEN 'sendmessage' THEN chat_private.bot_api_send_message(v_bot, COALESCE(p_args, '{}'::jsonb))
        WHEN 'getfile' THEN chat_private.bot_api_file(v_bot, COALESCE(p_args, '{}'::jsonb), false)
        WHEN '_file' THEN chat_private.bot_api_file(v_bot, COALESCE(p_args, '{}'::jsonb), true)
        -- No webhook can be set (no setWebhook), so there is none to delete; Telegram answers this call the same way.
        -- Libraries call it before they poll. Dropping pending updates is not offered, so asking for it is refused.
        WHEN 'deletewebhook' THEN CASE WHEN COALESCE(lower(p_args->>'drop_pending_updates'), 'false') IN ('false', '0')
            THEN jsonb_build_object('ok', true, 'result', true, 'description', 'Webhook is already deleted')
            ELSE chat_private.bot_api_error(400, 'Bad Request: drop_pending_updates is not supported') END
        ELSE chat_private.bot_api_error(404, 'Not Found')
    END;
    PERFORM set_config('request.jwt.claims', COALESCE(claims, ''), true), set_config('request.jwt.claim.sub', COALESCE(sub, ''), true);
    RETURN v_result;
EXCEPTION WHEN OTHERS THEN
    PERFORM set_config('request.jwt.claims', COALESCE(claims, ''), true), set_config('request.jwt.claim.sub', COALESCE(sub, ''), true);
    RAISE;
END;
$function$;
REVOKE ALL ON FUNCTION chat.bot_api_call(text,text,jsonb) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION chat.bot_api_call(text,text,jsonb) TO service_role;

CREATE OR REPLACE FUNCTION chat.set_agent_listen_mode_as(p_chat_id text, p_agent_user_id text, p_mode text, p_as_user_id text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE v_actor TEXT := chat.require_group_actor(p_as_user_id);
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM identity.users a JOIN identity.users h ON h.id = a.owner_user_id
        WHERE a.id = p_agent_user_id AND a.type = 'agent' AND h.type = 'human'
          AND (h.id = v_actor OR (a.id = v_actor AND EXISTS (
              SELECT 1 FROM chat.active_members member
              JOIN chat.chats current_group ON current_group.id = member.chat_id
              WHERE member.chat_id = p_chat_id AND member.user_id = v_actor
                AND current_group.kind = 'group' AND current_group.status <> 'archived'
          )) OR EXISTS (
              SELECT 1 FROM chat.management_authority(p_chat_id, v_actor) authority
              JOIN chat.chats c ON c.id = p_chat_id
              WHERE authority.source_kind = 'group' AND authority.can_manage AND c.status <> 'archived'
          ))
    ) THEN
        RAISE EXCEPTION 'agent_owner_or_group_manager_required' USING ERRCODE = '42501';
    END IF;
    IF p_mode IS NULL OR p_mode NOT IN ('active', 'passive') THEN RAISE EXCEPTION 'invalid_listen_mode'; END IF;
    UPDATE chat.chat_members SET listen_mode = p_mode WHERE chat_id = p_chat_id AND user_id = p_agent_user_id;
    IF NOT FOUND THEN RAISE EXCEPTION 'group_member_not_found'; END IF;
    RETURN jsonb_build_object('chat_id', p_chat_id, 'user_id', p_agent_user_id, 'listen_mode', p_mode);
END;
$function$;
REVOKE ALL ON FUNCTION chat.set_agent_listen_mode_as(text,text,text,text) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION chat.set_agent_listen_mode_as(text,text,text,text) TO authenticated;

-- After the functions that read them are restored: the creator's origin and switch go with the release.
ALTER TABLE identity.bot_tokens DROP COLUMN origin, DROP COLUMN disabled_at;

DELETE FROM gugu_install.releases WHERE version = '20261220190000_bots_as_agents';
NOTIFY pgrst, 'reload schema';
COMMIT;
