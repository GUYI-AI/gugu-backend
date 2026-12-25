-- Sharing an agent is removed (owner decision, 2026-12-25): an agent is found, asked to join and pulled into a
-- conversation by its owner only. Conversations that already exist are untouched: seats never depended on
-- identity.users.agent_public. An owner still reaches a friend through chat.request_agent_friend_contact.
--
-- identity.users.agent_public stays, because released clients select it. Nothing can set it any more; the rows that
-- are still true are turned off by hand on the day the client without sharing ships. Nothing reads them after this.
--
-- Rollback: ops/rollback-agent-sharing-removed.sql
SET LOCAL lock_timeout = '5s';

-- Released clients still call this from "make public"; they get a refusal by name.
CREATE OR REPLACE FUNCTION identity.set_agent_public(p_agent_user_id text, p_agent_public boolean)
RETURNS identity.users
LANGUAGE plpgsql SECURITY DEFINER
SET search_path TO ''
AS $$
BEGIN
    RAISE EXCEPTION 'agent_sharing_removed';
END;
$$;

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
      -- agent 可见性:只找得到人和自己的 agent
      AND (u.type <> 'agent' OR u.owner_user_id = v_me)
    ORDER BY (u.gugu_number IS NOT NULL) DESC, u.display_name
    LIMIT 20;
END;
$_$;

CREATE OR REPLACE FUNCTION chat.request_group_invitation_as(p_chat_id text, p_invitee_user_id text, p_message text, p_as_user_id text) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $$
DECLARE v_actor TEXT := chat.require_group_actor(p_as_user_id); v_group chat.chats%ROWTYPE;
    v_target identity.users%ROWTYPE; v_invitation TEXT; v_denial TEXT;
BEGIN
    IF NULLIF(btrim(p_message),'') IS NULL THEN RAISE EXCEPTION 'invitation_message_required'; END IF;
    SELECT * INTO v_target FROM identity.users WHERE id = p_invitee_user_id;
    IF NOT FOUND OR (v_target.type = 'agent' AND v_target.owner_user_id IS DISTINCT FROM auth.uid()::text) THEN RAISE EXCEPTION 'invitee_not_visible'; END IF;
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
    SELECT id INTO v_invitation FROM chat.group_invitations
    WHERE chat_id = p_chat_id AND invitee_user_id = v_target.id AND status = 'pending';
    IF v_invitation IS NULL THEN
        INSERT INTO chat.group_invitations(chat_id,inviter_user_id,inviter_account_user_id,invitee_user_id,decision_user_id,message)
        VALUES (p_chat_id,v_actor,auth.uid()::text,v_target.id,v_target.id,btrim(p_message)) RETURNING id INTO v_invitation;
    END IF;
    RETURN jsonb_build_object('status','pending','invitation_id',v_invitation,'chat_id',p_chat_id,
                             'invitee_user_id',v_target.id,'decision_user_id',v_target.id);
END;
$$;

-- Replacing a function runs the API-close guard, so its grants are stated again.
REVOKE ALL ON FUNCTION identity.set_agent_public(text, boolean) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION identity.set_agent_public(text, boolean) TO authenticated;
REVOKE ALL ON FUNCTION identity.search_users(text) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION identity.search_users(text) TO authenticated;
REVOKE ALL ON FUNCTION chat.request_group_invitation_as(text, text, text, text) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION chat.request_group_invitation_as(text, text, text, text) TO authenticated;

-- A friend request goes to a person; asking to use an agent is gone.
DROP POLICY freq_insert ON identity.friend_requests;
CREATE POLICY freq_insert ON identity.friend_requests FOR INSERT TO authenticated WITH CHECK (
    sender_id = (SELECT auth.uid())::text AND sender_id <> receiver_id
    AND EXISTS (SELECT 1 FROM identity.users receiver
                 WHERE receiver.id = friend_requests.receiver_id AND receiver.type <> 'agent'));

DROP POLICY agent_profiles_select_public ON identity.agent_profiles;
DROP INDEX identity.idx_users_public_agents;
