-- Who needs no friendship. Two people message each other when they are friends or hooks.friendship_exempt says so.
-- A friend added to a group is invited and accepts; an exempt person is seated at once. Nobody is exempt until an
-- extension replaces the hook. Only two live people are ever asked about, so an extension cannot open an agent's door
-- or bring a removed account back, and a hook that fails exempts nobody. An exempt addition is still judged by
-- hooks.invite_policy, like any other. Rollback: ops/rollback-friendship-exempt.sql
SET LOCAL lock_timeout = '5s';

CREATE FUNCTION hooks.friendship_exempt(p_user_a text, p_user_b text) RETURNS boolean
LANGUAGE sql STABLE SET search_path TO 'pg_catalog'
AS $$ SELECT false $$;
REVOKE ALL ON FUNCTION hooks.friendship_exempt(text, text) FROM PUBLIC, anon, authenticated, service_role;

CREATE FUNCTION chat.friendship_exempt(p_user_a text, p_user_b text) RETURNS boolean
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path TO ''
AS $$
BEGIN
    IF (SELECT count(*) FROM identity.users u WHERE u.id IN (p_user_a, p_user_b) AND u.type = 'human') <> 2
       OR NOT identity.user_is_live(p_user_a) OR NOT identity.user_is_live(p_user_b) THEN RETURN false; END IF;
    BEGIN
        RETURN COALESCE(hooks.friendship_exempt(p_user_a, p_user_b), false);
    EXCEPTION WHEN OTHERS THEN
        -- The error's own text may carry account data, so only its code is logged.
        RAISE LOG 'hooks.friendship_exempt failed (SQLSTATE %), so nobody is exempt', SQLSTATE;
        RETURN false;
    END;
END;
$$;
REVOKE ALL ON FUNCTION chat.friendship_exempt(text, text) FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION chat_private.require_human_friendship(p_user_a text, p_user_b text) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $$
BEGIN
  -- Agent conversations keep their own ownership/social-group contracts.
  IF NOT EXISTS (
    SELECT 1 FROM identity.users a, identity.users b
    WHERE a.id = p_user_a AND b.id = p_user_b
      AND a.type = 'human' AND b.type = 'human'
  ) THEN RETURN; END IF;

  -- Same canonical relationship and live-identity semantics as active_friendships.
  -- SHARE conflicts with DELETE and keeps removal from committing ahead of a
  -- write authorized by this row. A waiter rechecks the row after removal.
  PERFORM 1 FROM identity.friendships f
  WHERE f.user_a_id = LEAST(p_user_a, p_user_b)
    AND f.user_b_id = GREATEST(p_user_a, p_user_b)
    AND identity.user_is_live(f.user_a_id)
    AND identity.user_is_live(f.user_b_id)
  FOR SHARE OF f;
  -- Friends never depend on the hook.
  IF NOT FOUND AND NOT chat.friendship_exempt(p_user_a, p_user_b) THEN
    RAISE EXCEPTION 'dm_friendship_required'
      USING ERRCODE = '42501', HINT = 'dm_friendship_required';
  END IF;
END;
$$;
REVOKE ALL ON FUNCTION chat_private.require_human_friendship(text, text) FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION chat.request_group_invitation_as_v2(p_chat_id text, p_invitee_user_id text, p_message text, p_as_user_id text, p_confirmed boolean DEFAULT false)
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO ''
AS $$
DECLARE v_actor TEXT := chat.require_group_actor(p_as_user_id); v_group chat.chats%ROWTYPE;
    v_target identity.users%ROWTYPE; v_invitation TEXT; v_denial TEXT;
BEGIN
    IF NULLIF(btrim(p_message),'') IS NULL THEN RAISE EXCEPTION 'invitation_message_required'; END IF;
    SELECT * INTO v_target FROM identity.users WHERE id = p_invitee_user_id;
    IF NOT FOUND OR (v_target.type = 'agent' AND v_target.owner_user_id IS DISTINCT FROM auth.uid()::text) THEN RAISE EXCEPTION 'invitee_not_visible'; END IF;
    -- Direct related membership uses the very same add-agent door as the picker.
    IF v_target.type = 'agent' AND chat.group_related(v_actor,v_target.id) THEN
        RETURN chat.add_group_agent_v2(p_chat_id,v_target.id,p_message,v_actor,p_confirmed => p_confirmed);
    END IF;
    IF chat.group_related(v_actor,v_target.id) OR chat.friendship_exempt(v_actor,v_target.id) THEN
        PERFORM chat.lock_lines(ARRAY[p_chat_id]); -- @@@line-first: the line before the chats row (gugu-dev#2284)
        PERFORM 1 FROM chat.chats WHERE id = p_chat_id FOR UPDATE;
        v_denial := chat.group_add_denial(p_chat_id,v_target.id,v_actor);
        IF v_denial IS NOT NULL THEN RAISE EXCEPTION '%',v_denial; END IF;
        IF chat.is_chat_member(p_chat_id,v_target.id) THEN
            RETURN jsonb_build_object('status','already_member','chat_id',p_chat_id,'invitee_user_id',v_target.id);
        END IF;
        PERFORM chat.require_invite_policy(p_chat_id,v_actor,ARRAY[v_target.id],p_confirmed);
        PERFORM chat.insert_group_member(p_chat_id,v_target.id);
        RETURN jsonb_build_object('status','joined','chat_id',p_chat_id,'invitee_user_id',v_target.id);
    END IF;
    v_group := chat.require_group_inviter(p_chat_id,v_actor);
    IF chat.is_chat_member(p_chat_id,v_target.id) THEN
        RETURN jsonb_build_object('status','already_member','chat_id',p_chat_id,'invitee_user_id',v_target.id); END IF;
    SELECT id INTO v_invitation FROM chat.group_invitations
    WHERE chat_id = p_chat_id AND invitee_user_id = v_target.id AND status = 'pending';
    IF v_invitation IS NULL THEN
        PERFORM chat.require_invite_policy(p_chat_id,v_actor,ARRAY[v_target.id],p_confirmed);
        INSERT INTO chat.group_invitations(chat_id,inviter_user_id,inviter_account_user_id,invitee_user_id,decision_user_id,message)
        VALUES (p_chat_id,v_actor,auth.uid()::text,v_target.id,v_target.id,btrim(p_message)) RETURNING id INTO v_invitation;
    END IF;
    RETURN jsonb_build_object('status','pending','invitation_id',v_invitation,'chat_id',p_chat_id,
                             'invitee_user_id',v_target.id,'decision_user_id',v_target.id);
END;
$$;
REVOKE ALL ON FUNCTION chat.request_group_invitation_as_v2(text, text, text, text, boolean) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION chat.request_group_invitation_as_v2(text, text, text, text, boolean) TO authenticated;
