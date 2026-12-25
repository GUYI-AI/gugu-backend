-- Restores what 20261225070000_agent_sharing_removed.sql replaced.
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

