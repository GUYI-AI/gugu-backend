-- Restores what 20261225070000_agent_sharing_removed.sql replaced. The requests it refused stay refused.
BEGIN;
SET LOCAL lock_timeout = '5s';
LOCK TABLE identity.users IN ACCESS EXCLUSIVE MODE;
SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('gugu:foundation-install:v1', 0));
DO $order$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM gugu_install.releases WHERE version = '20261225070000_agent_sharing_removed')
       OR EXISTS (SELECT 1 FROM gugu_install.releases WHERE version <> 'foundation-v1' AND version > '20261225070000_agent_sharing_removed') THEN
        RAISE EXCEPTION '20261225070000_agent_sharing_removed rollback requires its release and no later release';
    END IF;
END $order$;

CREATE OR REPLACE FUNCTION identity.set_agent_public(p_agent_user_id text, p_agent_public boolean) RETURNS identity.users
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'identity', 'public', 'pg_catalog'
    AS $$
DECLARE
    v_owner_user_id TEXT := auth.uid()::text;
    v_agent identity.users%ROWTYPE;
BEGIN
    IF v_owner_user_id IS NULL THEN
        RAISE EXCEPTION 'Not authenticated';
    END IF;

    UPDATE identity.users
       SET agent_public = COALESCE(p_agent_public, false),
           mycel_id = CASE
               WHEN COALESCE(p_agent_public, false) AND mycel_id IS NULL
                   THEN nextval('identity.mycel_id_seq')
               ELSE mycel_id
           END,
           updated_at = now()
     WHERE id = NULLIF(p_agent_user_id, '')
       AND type = 'agent'
       AND owner_user_id = v_owner_user_id
     RETURNING * INTO v_agent;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Agent is not owned by current user';
    END IF;

    RETURN v_agent;
END;
$$;

REVOKE ALL ON FUNCTION identity.set_agent_public(p_agent_user_id text, p_agent_public boolean) FROM PUBLIC;
GRANT ALL ON FUNCTION identity.set_agent_public(p_agent_user_id text, p_agent_public boolean) TO authenticated;

CREATE OR REPLACE FUNCTION identity.search_users(p_query text) RETURNS TABLE(id text, gugu_number integer, display_name text, avatar text, bio text, type text, owner_user_id text, agent_public boolean, desired_status text, device_id text, created_at timestamp with time zone, updated_at timestamp with time zone)
    LANGUAGE plpgsql STABLE SECURITY DEFINER
    SET search_path TO 'identity', 'public', 'pg_catalog'
    AS $_$
DECLARE
    v_q     TEXT := btrim(p_query);
    v_me    TEXT := auth.uid()::text;
    -- LIKE 元字符转义:让查询串里的 % / _ 当字面量,不被用户注入成通配(子串搜索的 % 是我们自己加的）。
    v_like  TEXT := replace(replace(replace(v_q, '\', '\\'), '%', '\%'), '_', '\_');
BEGIN
    IF v_q = '' THEN
        RETURN;
    END IF;

    RETURN QUERY
    SELECT u.id, u.gugu_number, u.display_name, u.avatar, u.bio, u.type,
           u.owner_user_id, u.agent_public, u.desired_status, u.device_id,
           u.created_at, u.updated_at
    FROM identity.users u
    WHERE identity.user_is_live(u.id) AND u.id <> COALESCE(v_me, '')
      AND (
            -- 昵称子串(大小写不敏感)
            u.display_name ILIKE '%' || v_like || '%' ESCAPE '\'
            -- 咕咕号精确(纯数字查询时)。限 1-9 位:int4 上限 2147483647(10 位),9 位必然安全;
            -- 10 位以上的数字串不匹配此支(落空返回「未找到」),避免 v_q::integer 溢出使整个 RPC 报错。
            OR (v_q ~ '^\d{1,9}$' AND u.gugu_number = v_q::integer)
            -- 完整邮箱精确(regex 白名单 + 等值,无通配 → 不可枚举;email 仅在此 definer 内被读，绝不返回)
            OR (v_q ~ '^[A-Za-z0-9._+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$' AND lower(u.email) = lower(v_q))
          )
      -- agent 可见性(沿用客户端 searchUsers 语义):人 / 自己的 agent / 公开 agent
      AND (u.type <> 'agent' OR u.owner_user_id = v_me OR u.agent_public = true)
    ORDER BY (u.gugu_number IS NOT NULL) DESC, u.display_name
    LIMIT 20;
END;
$_$;

REVOKE ALL ON FUNCTION identity.search_users(p_query text) FROM PUBLIC;
GRANT ALL ON FUNCTION identity.search_users(p_query text) TO authenticated;

CREATE OR REPLACE FUNCTION chat.request_group_invitation_as(p_chat_id text, p_invitee_user_id text, p_message text, p_as_user_id text) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $$
DECLARE v_actor TEXT := chat.require_group_actor(p_as_user_id); v_group chat.chats%ROWTYPE;
    v_target identity.users%ROWTYPE; v_decider TEXT; v_invitation TEXT; v_denial TEXT;
BEGIN
    IF NULLIF(btrim(p_message),'') IS NULL THEN RAISE EXCEPTION 'invitation_message_required'; END IF;
    SELECT * INTO v_target FROM identity.users WHERE id = p_invitee_user_id;
    IF NOT FOUND OR (v_target.type = 'agent' AND v_target.owner_user_id <> auth.uid()::text
                     AND NOT COALESCE(v_target.agent_public,false)) THEN RAISE EXCEPTION 'invitee_not_visible'; END IF;
    -- Direct related membership uses the very same add-agent door as the picker.
    IF v_target.type = 'agent' AND chat.group_related(v_actor,v_target.id) THEN
        RETURN chat.add_group_agent(p_chat_id,v_target.id,p_message,v_actor);
    END IF;
    IF chat.group_related(v_actor,v_target.id) THEN
        PERFORM 1 FROM chat.chats WHERE id = p_chat_id FOR UPDATE;
        v_denial := chat.group_add_denial(p_chat_id,v_target.id,v_actor);
        IF v_denial IS NOT NULL THEN RAISE EXCEPTION '%',v_denial; END IF;
        IF chat.is_chat_member(p_chat_id,v_target.id) THEN
            RETURN jsonb_build_object('status','already_member','chat_id',p_chat_id,'invitee_user_id',v_target.id);
        END IF;
        PERFORM chat.insert_group_member(p_chat_id,v_target.id);
        RETURN jsonb_build_object('status','joined','chat_id',p_chat_id,'invitee_user_id',v_target.id);
    END IF;
    v_group := chat.require_group_inviter(p_chat_id,v_actor);
    IF chat.is_chat_member(p_chat_id,v_target.id) THEN
        RETURN jsonb_build_object('status','already_member','chat_id',p_chat_id,'invitee_user_id',v_target.id); END IF;
    v_decider := CASE WHEN v_target.type = 'agent' THEN v_target.owner_user_id ELSE v_target.id END;
    IF v_decider IS NULL THEN RAISE EXCEPTION 'invitee_has_no_decider'; END IF;
    SELECT id INTO v_invitation FROM chat.group_invitations
    WHERE chat_id = p_chat_id AND invitee_user_id = v_target.id AND status = 'pending';
    IF v_invitation IS NULL THEN
        INSERT INTO chat.group_invitations(chat_id,inviter_user_id,inviter_account_user_id,invitee_user_id,decision_user_id,message)
        VALUES (p_chat_id,v_actor,auth.uid()::text,v_target.id,v_decider,btrim(p_message)) RETURNING id INTO v_invitation;
    END IF;
    RETURN jsonb_build_object('status','pending','invitation_id',v_invitation,'chat_id',p_chat_id,
                             'invitee_user_id',v_target.id,'decision_user_id',v_decider);
END;
$$;

REVOKE ALL ON FUNCTION chat.request_group_invitation_as(p_chat_id text, p_invitee_user_id text, p_message text, p_as_user_id text) FROM PUBLIC;
GRANT ALL ON FUNCTION chat.request_group_invitation_as(p_chat_id text, p_invitee_user_id text, p_message text, p_as_user_id text) TO authenticated;

DROP POLICY freq_insert ON identity.friend_requests;
CREATE POLICY freq_insert ON identity.friend_requests FOR INSERT TO authenticated WITH CHECK (((sender_id = ( SELECT (auth.uid())::text AS uid)) AND (sender_id <> receiver_id) AND ((EXISTS ( SELECT 1
   FROM identity.users receiver
  WHERE ((receiver.id = friend_requests.receiver_id) AND (receiver.type <> 'agent'::text)))) OR (EXISTS ( SELECT 1
   FROM identity.users receiver
  WHERE ((receiver.id = friend_requests.receiver_id) AND (receiver.type = 'agent'::text) AND (receiver.agent_public = true)))))));

CREATE POLICY agent_profiles_select_public ON identity.agent_profiles FOR SELECT TO authenticated USING ((EXISTS ( SELECT 1
   FROM identity.users u
  WHERE ((u.id = (agent_profiles.id)::text) AND (u.type = 'agent'::text) AND (u.agent_public = true)))));

CREATE INDEX idx_users_public_agents ON identity.users USING btree (owner_user_id, display_name) WHERE ((type = 'agent'::text) AND (agent_public = true));

CREATE OR REPLACE FUNCTION identity.accept_friend_request_by_id(p_request_id text, p_locale text DEFAULT NULL::text) RETURNS TABLE(chat_id text, name text, kind text, created boolean)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'identity', 'chat', 'public', 'pg_catalog'
    AS $$
DECLARE
    v_me TEXT := auth.uid()::text;
    v_sender_id TEXT;
    v_receiver_id TEXT;
    v_receiver_type TEXT;
    v_receiver_owner_user_id TEXT;
    v_sender_type TEXT;
    v_request_status TEXT;
    v_request_message TEXT;
    v_a_id TEXT;
    v_b_id TEXT;
    v_group_chat_id TEXT;
    v_group_name TEXT;
    v_group_created BOOLEAN;
    v_target_chat_id TEXT;
    v_target_name TEXT;
    v_target_kind TEXT;
    v_target_created BOOLEAN := false;
    v_message_row RECORD;
BEGIN
    SELECT fr.sender_id,
           fr.receiver_id,
           fr.status,
           fr.message,
           receiver.type,
           receiver.owner_user_id,
           sender.type
      INTO v_sender_id,
           v_receiver_id,
           v_request_status,
           v_request_message,
           v_receiver_type,
           v_receiver_owner_user_id,
           v_sender_type
      FROM identity.friend_requests fr
      JOIN identity.users receiver ON receiver.id = fr.receiver_id
      JOIN identity.users sender ON sender.id = fr.sender_id
     WHERE fr.id = p_request_id
       AND (
           fr.receiver_id = v_me
           OR (
               receiver.type = 'agent'
               AND receiver.owner_user_id = v_me
           )
       )
     FOR UPDATE OF fr;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Friend request not found';
    END IF;

    IF v_request_status = 'rejected' THEN
        RAISE EXCEPTION 'Friend request not found';
    END IF;

    IF v_request_status = 'pending' THEN
        UPDATE identity.friend_requests
           SET status = 'accepted', updated_at = now()
         WHERE id = p_request_id;
    END IF;

    -- Agent requests never create an agent-human friendship. The owner accepts the
    -- request into the idempotent owner+agent+requester social group.
    IF v_receiver_type = 'agent' THEN
        IF v_receiver_owner_user_id <> v_me THEN
            RAISE EXCEPTION 'Agent is not owned by current user';
        END IF;
        IF v_sender_type <> 'human' THEN
            RAISE EXCEPTION 'Agent requests must be sent by a human user';
        END IF;

        SELECT social_group.chat_id,
               social_group.name,
               social_group.created
          INTO v_group_chat_id,
               v_group_name,
               v_group_created
          FROM chat.get_or_create_agent_social_group(
              v_receiver_id,
              ARRAY[v_sender_id]::TEXT[]
          ) AS social_group;
        IF NOT FOUND OR v_group_chat_id IS NULL THEN
            RAISE EXCEPTION 'agent social group was not created';
        END IF;

        v_target_chat_id := v_group_chat_id;
        v_target_name := v_group_name;
        v_target_kind := 'group';
        v_target_created := v_group_created;
    ELSE
        IF v_receiver_type <> 'human' OR v_sender_type <> 'human' THEN
            RAISE EXCEPTION 'Friendships are only between human users';
        END IF;

        IF v_sender_id < v_receiver_id THEN
            v_a_id := v_sender_id;
            v_b_id := v_receiver_id;
        ELSE
            v_a_id := v_receiver_id;
            v_b_id := v_sender_id;
        END IF;

        INSERT INTO identity.friendships (user_a_id, user_b_id)
        VALUES (v_a_id, v_b_id)
        ON CONFLICT DO NOTHING;

        v_target_chat_id := chat.open_dm(v_sender_id);
    END IF;

    -- The request id makes publication safe across acceptance retries. The sender
    -- remains the human who wrote the request, including in an agent social group.
    IF NULLIF(btrim(v_request_message), '') IS NOT NULL THEN
        SELECT *
          INTO v_message_row
          FROM chat.send_message_idempotent(
              'friend-request:' || p_request_id,
              v_target_chat_id,
              v_sender_id,
              NULL,
              btrim(v_request_message),
              'text',
              NULL,
              NULL,
              false,
              false
          );
        IF NOT FOUND THEN
            RAISE EXCEPTION 'friend request greeting message was not persisted';
        END IF;
    END IF;

    -- The accepter's first line in the DM, after the note (if any): the requester sees they were accepted.
    IF v_receiver_type = 'human' THEN
        SELECT *
          INTO v_message_row
          FROM chat.send_message_idempotent(
              'friend-accept:' || p_request_id,
              v_target_chat_id,
              v_receiver_id,
              NULL,
              CASE WHEN p_locale = 'en-US'
                   THEN 'I accepted your friend request. Now we can start chatting.'
                   ELSE '我通过了你的好友申请，现在我们可以开始聊天了' END,
              'text',
              NULL,
              NULL,
              false,
              false
          );
        IF NOT FOUND THEN
            RAISE EXCEPTION 'friend acceptance message was not persisted';
        END IF;
    END IF;

    chat_id := v_target_chat_id;
    name := v_target_name;
    kind := v_target_kind;
    created := v_target_created;
    RETURN NEXT;
END;
$$;
CREATE OR REPLACE FUNCTION chat.decide_group_invitation_as(p_invitation_id text, p_accept boolean, p_as_user_id text) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $$
DECLARE v_actor TEXT := chat.require_group_actor(p_as_user_id); v_inv chat.group_invitations%ROWTYPE;
    v_group chat.chats%ROWTYPE; v_target identity.users%ROWTYPE; v_members TEXT[]; v_count INTEGER;
    v_queue BOOLEAN; v_request TEXT; v_denial TEXT;
BEGIN
    IF p_accept IS NULL OR NOT EXISTS (SELECT 1 FROM identity.users WHERE id=v_actor AND type='human') THEN
        RAISE EXCEPTION 'invited_human_or_owner_required' USING ERRCODE = '42501'; END IF;
    SELECT * INTO v_inv FROM chat.group_invitations WHERE id=p_invitation_id AND decision_user_id=v_actor;
    IF NOT FOUND THEN RAISE EXCEPTION 'invitation_not_addressed_to_actor' USING ERRCODE = '42501'; END IF;
    PERFORM chat.lock_lines(ARRAY[v_inv.chat_id]); -- @@@line-first: the line before the chats row (gugu-dev#2284)
    PERFORM 1 FROM chat.chats WHERE id=v_inv.chat_id FOR UPDATE;
    SELECT * INTO v_inv FROM chat.group_invitations WHERE id=p_invitation_id FOR UPDATE;
    IF v_inv.status <> 'pending' THEN
        IF v_inv.status <> (CASE WHEN p_accept THEN 'accepted' ELSE 'rejected' END) THEN RAISE EXCEPTION 'invitation_already_decided'; END IF;
        RETURN jsonb_build_object('status',v_inv.status,'invitation_id',v_inv.id,'chat_id',v_inv.chat_id);
    END IF;
    IF NOT p_accept THEN
        UPDATE chat.group_invitations SET status='rejected',updated_at=now() WHERE id=v_inv.id;
        RETURN jsonb_build_object('status','rejected','invitation_id',v_inv.id,'chat_id',v_inv.chat_id);
    END IF;
    v_group := chat.require_group_inviter(v_inv.chat_id,v_inv.inviter_user_id);
    SELECT * INTO v_target FROM identity.users WHERE id=v_inv.invitee_user_id FOR SHARE;
    IF NOT FOUND OR (v_target.type='agent' AND v_target.owner_user_id IS DISTINCT FROM v_actor)
        OR (v_target.type='human' AND v_target.id<>v_actor) THEN RAISE EXCEPTION 'invited_human_or_owner_required'; END IF;
    v_denial := chat.group_add_denial(v_group.id,v_target.id,v_inv.inviter_user_id,false,true);
    v_queue := v_denial = 'agent_join_requires_manager';
    IF v_denial IS NOT NULL AND NOT v_queue THEN RAISE EXCEPTION '%',v_denial; END IF;
    v_queue := COALESCE(v_queue,false);
    v_members := CASE WHEN v_target.type='agent' AND NOT v_queue THEN ARRAY[v_actor,v_target.id] ELSE ARRAY[v_actor] END;
    SELECT count(*) INTO v_count FROM chat.active_members m JOIN identity.users u ON u.id = m.user_id WHERE m.chat_id = v_group.id AND u.session_archived_at IS NULL;
    IF v_count+(SELECT count(*) FROM unnest(v_members) m(id) WHERE NOT chat.is_chat_member(v_group.id,m.id))>v_group.max_members THEN
        RAISE EXCEPTION 'member_limit_reached'; END IF;
    PERFORM chat.insert_group_member(v_group.id, m.id) FROM unnest(v_members) m(id);
    UPDATE chat.group_invitations SET status='accepted',updated_at=now() WHERE id=v_inv.id;
    IF v_inv.kind='friend_contact' AND NOT v_queue THEN
        INSERT INTO chat.messages(id,chat_id,sender_user_id,content,content_type,to_user_ids,client_message_id)
        VALUES (gen_random_uuid()::text,v_group.id,v_inv.inviter_user_id,v_inv.message,'text',ARRAY[v_target.id],'invitation-note:'||v_inv.id)
        ON CONFLICT (chat_id,client_message_id) WHERE client_message_id IS NOT NULL DO NOTHING;
    END IF;
    IF v_queue THEN
        v_request:=chat.queue_agent_join_request(v_group.id,v_target.id,v_inv.inviter_user_id,v_inv.message);
        RETURN jsonb_build_object('status','pending_approval','invitation_id',v_inv.id,'chat_id',v_group.id,'request_id',v_request);
    END IF;
    RETURN jsonb_build_object('status','accepted','invitation_id',v_inv.id,'chat_id',v_group.id);
END;
$$;
CREATE FUNCTION chat.get_or_create_agent_social_group(p_agent_user_id text, p_other_user_ids text[]) RETURNS TABLE(chat_id text, name text, created boolean)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'chat', 'identity', 'public', 'pg_catalog'
    AS $$
DECLARE
    v_owner_user_id TEXT := auth.uid()::text;
    v_agent_user_id TEXT := NULLIF(p_agent_user_id, '');
    v_agent_name TEXT;
    v_other_user_ids TEXT[];
    v_other_user_names TEXT[];
    v_all_member_ids TEXT[];
    v_member_key TEXT;
    v_group_name TEXT;
    v_existing_chat_id TEXT;
    v_existing_name TEXT;
    v_chat_id TEXT;
BEGIN
    IF v_owner_user_id IS NULL THEN
        RAISE EXCEPTION 'Not authenticated';
    END IF;

    IF v_agent_user_id IS NULL THEN
        RAISE EXCEPTION 'Agent is required';
    END IF;

    SELECT u.display_name
      INTO v_agent_name
      FROM identity.users u
     WHERE u.id = v_agent_user_id
       AND u.type = 'agent'
       AND u.owner_user_id = v_owner_user_id;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Agent is not owned by current user';
    END IF;

    SELECT COALESCE(array_agg(id ORDER BY first_ord), ARRAY[]::TEXT[])
      INTO v_other_user_ids
      FROM (
          SELECT id, MIN(ord) AS first_ord
            FROM unnest(COALESCE(p_other_user_ids, ARRAY[]::TEXT[]))
                 WITH ORDINALITY AS input(id, ord)
           WHERE NULLIF(id, '') IS NOT NULL
             AND id <> v_owner_user_id
             AND id <> v_agent_user_id
           GROUP BY id
      ) normalized;

    IF cardinality(v_other_user_ids) = 0 THEN
        RAISE EXCEPTION 'Agent social group requires at least one other human member';
    END IF;

    IF (
        SELECT COUNT(*)
          FROM identity.users u
         WHERE u.id = ANY(v_other_user_ids)
           AND u.type = 'human'
    ) <> cardinality(v_other_user_ids) THEN
        RAISE EXCEPTION 'Selected member is not a human user';
    END IF;

    -- Owner friends may be contacted by the agent; a human who has an accepted
    -- request to this agent is also authorized to use the same group path.
    IF EXISTS (
        SELECT 1
          FROM unnest(v_other_user_ids) AS selected(id)
         WHERE NOT EXISTS (
             SELECT 1
               FROM identity.active_friendships f
              WHERE f.user_a_id = LEAST(v_owner_user_id, selected.id)
                AND f.user_b_id = GREATEST(v_owner_user_id, selected.id)
         )
           AND NOT EXISTS (
               SELECT 1
                 FROM identity.friend_requests fr
                WHERE fr.sender_id = selected.id
                  AND fr.receiver_id = v_agent_user_id
                  AND fr.status = 'accepted'
           )
    ) THEN
        RAISE EXCEPTION 'Selected human member is neither an owner friend nor an accepted agent requester';
    END IF;

    SELECT array_agg(u.display_name ORDER BY input.ord)
      INTO v_other_user_names
      FROM unnest(v_other_user_ids) WITH ORDINALITY AS input(id, ord)
      JOIN identity.users u ON u.id = input.id;

    IF cardinality(v_other_user_names) = 1 THEN
        v_group_name := v_agent_name || '、' || v_other_user_names[1];
    ELSIF cardinality(v_other_user_names) <= 3 THEN
        v_group_name := v_agent_name || '、' || array_to_string(v_other_user_names, '、');
    ELSE
        v_group_name := v_agent_name || '、' || v_other_user_names[1]
            || '等' || cardinality(v_other_user_names)::TEXT || '人';
    END IF;

    v_all_member_ids := ARRAY[v_owner_user_id, v_agent_user_id] || v_other_user_ids;

    SELECT array_to_string(array_agg(member_id ORDER BY member_id), ':')
      INTO v_member_key
      FROM unnest(v_all_member_ids) AS member_id;

    PERFORM pg_advisory_xact_lock(
        hashtextextended('chat:group-members:' || v_member_key, 0)
    );

    SELECT c.id, c.name
      INTO v_existing_chat_id, v_existing_name
      FROM chat.chats c
     WHERE c.kind = 'group'
       AND c.status = 'active'
       AND (
           SELECT COUNT(*)
             FROM chat.active_members cm
            WHERE cm.chat_id = c.id
       ) = cardinality(v_all_member_ids)
       AND NOT EXISTS (
           SELECT 1
             FROM chat.active_members cm
            WHERE cm.chat_id = c.id
              AND NOT (cm.user_id = ANY(v_all_member_ids))
       )
       AND EXISTS (
           SELECT 1
             FROM chat.active_members cm
            WHERE cm.chat_id = c.id
              AND cm.user_id = v_owner_user_id
              AND cm.role = 'owner'
       )
     ORDER BY c.created_at ASC
     LIMIT 1;

    IF v_existing_chat_id IS NOT NULL THEN
        chat_id := v_existing_chat_id;
        name := COALESCE(v_existing_name, v_group_name);
        created := false;
        RETURN NEXT;
        RETURN;
    END IF;

    v_chat_id := gen_random_uuid()::text;

    SET CONSTRAINTS ALL DEFERRED;

    INSERT INTO chat.chats (id, kind, name, creator_user_id)
    VALUES (v_chat_id, 'group', v_group_name, v_owner_user_id);

    INSERT INTO chat.chat_members (chat_id, user_id, role)
    SELECT v_chat_id, member.user_id, member.role
      FROM (
          SELECT v_owner_user_id AS user_id, 'owner'::TEXT AS role
          UNION ALL
          SELECT v_agent_user_id AS user_id, 'member'::TEXT AS role
          UNION ALL
          SELECT other_user_id AS user_id, 'member'::TEXT AS role
            FROM unnest(v_other_user_ids) AS other_user_id
      ) member;

    INSERT INTO chat.group_agent_states (
        chat_id,
        agent_user_id,
        functional_role,
        capability_roles,
        last_action,
        updated_at
    )
    VALUES (
        v_chat_id,
        v_agent_user_id,
        'member',
        ARRAY['member']::TEXT[],
        '已加入群聊',
        now()
    );

    chat_id := v_chat_id;
    name := v_group_name;
    created := true;
    RETURN NEXT;
END;
$$;
REVOKE ALL ON FUNCTION identity.accept_friend_request_by_id(text, text) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION identity.accept_friend_request_by_id(text, text) TO authenticated;
REVOKE ALL ON FUNCTION chat.decide_group_invitation_as(text, boolean, text) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION chat.decide_group_invitation_as(text, boolean, text) TO authenticated;
REVOKE ALL ON FUNCTION chat.get_or_create_agent_social_group(text, text[]) FROM PUBLIC, anon, authenticated, service_role;

DELETE FROM gugu_install.releases WHERE version = '20261225070000_agent_sharing_removed';
COMMIT;
