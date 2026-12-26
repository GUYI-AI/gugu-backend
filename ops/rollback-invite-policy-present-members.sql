-- Rollback of 20261225135000_invite_policy_present_members.sql: unanswered invitations and agents awaiting approval count again, and '*' stands
-- for whoever opens an invitation link.
BEGIN;
SET LOCAL lock_timeout = '5s';
SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('gugu:foundation-install:v1', 0));
DO $order$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM gugu_install.releases WHERE version = '20261225135000_invite_policy_present_members')
       OR EXISTS (SELECT 1 FROM gugu_install.releases WHERE version <> 'foundation-v1' AND version > '20261225135000_invite_policy_present_members') THEN
        RAISE EXCEPTION '20261225135000_invite_policy_present_members rollback requires its release and no later release';
    END IF;
END $order$;

CREATE OR REPLACE FUNCTION chat.unsandboxed_agents(p_chat_id text, p_invitees text[]) RETURNS TABLE(agent_user_id text, owner_user_id text, display_name text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO ''
AS $$
    SELECT u.id, u.owner_user_id, u.display_name
      FROM (SELECT m.user_id FROM chat.active_members m WHERE m.chat_id = p_chat_id
            UNION SELECT q.requester_user_id FROM chat.group_join_requests q WHERE q.chat_id = p_chat_id AND q.status = 'pending'
            UNION SELECT unnest(p_invitees)) seat
      JOIN identity.users u ON u.id = seat.user_id AND u.type = 'agent'
      LEFT JOIN identity.agent_sandbox_reports r ON r.agent_user_id = u.id AND r.device_id = u.device_id
     WHERE r.sandboxed IS NOT TRUE;
$$;
REVOKE ALL ON FUNCTION chat.unsandboxed_agents(text, text[]) FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION chat.invite_policy_default(p_chat_id text, p_actor text, p_invitees text[], p_rule_on boolean) RETURNS text
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path TO ''
AS $$
DECLARE
    -- A topic's people come from its source group, so the addition is judged there.
    v_chat text := COALESCE((SELECT c.source_chat_id FROM chat.chats c WHERE c.id = p_chat_id AND c.kind = 'topic'), p_chat_id);
    v_actor identity.users%ROWTYPE;
    v_pending text[];
    v_new text[];
BEGIN
    IF p_rule_on IS NOT TRUE THEN RETURN 'allow'; END IF;
    SELECT * INTO STRICT v_actor FROM identity.users WHERE id = p_actor;
    -- People invited and agents awaiting approval were let through earlier and enter without being judged again, so they
    -- count now: otherwise two additions, each harmless alone, would get past the rule.
    v_pending := ARRAY(
        SELECT i.invitee_user_id FROM chat.group_invitations i WHERE i.chat_id = v_chat AND i.status = 'pending'
        UNION
        SELECT q.requester_user_id FROM chat.group_join_requests q JOIN identity.users u ON u.id = q.requester_user_id
         WHERE q.chat_id = v_chat AND q.status = 'pending' AND u.type = 'agent');
    v_new := ARRAY(
        SELECT DISTINCT i.id FROM unnest(p_invitees) AS i(id)
         WHERE i.id <> ALL (v_pending)
           AND NOT EXISTS (SELECT 1 FROM chat.active_members m WHERE m.chat_id = v_chat AND m.user_id = i.id));
    IF cardinality(v_new) = 0 THEN RETURN 'allow'; END IF;
    IF v_actor.type = 'agent' AND EXISTS (
        SELECT 1 FROM unnest(v_new) AS i(id) LEFT JOIN identity.users u ON u.id = i.id
         WHERE i.id <> p_actor AND (i.id = 'agent' OR u.type = 'agent')) THEN
        RETURN 'refuse';
    END IF;
    IF EXISTS (
        SELECT 1
          FROM (SELECT m.user_id FROM chat.active_members m WHERE m.chat_id = v_chat
                UNION SELECT unnest(v_pending || v_new)) seat
          LEFT JOIN identity.users u ON u.id = seat.user_id
         WHERE seat.user_id <> 'agent'
           AND COALESCE(u.owner_user_id, u.id) IS DISTINCT FROM COALESCE(v_actor.owner_user_id, v_actor.id))
       AND chat.has_unsandboxed_agent(v_chat, v_new) THEN
        RETURN 'confirm';
    END IF;
    RETURN 'allow';
END;
$$;
REVOKE ALL ON FUNCTION chat.invite_policy_default(text, text, text[], boolean) FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION chat.check_invite_policy_as(p_chat_id text, p_invitees text[], p_as_user_id text) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path TO ''
AS $$
DECLARE
    v_actor text := chat.require_group_actor(p_as_user_id);
    v_chat chat.chats%ROWTYPE;
    v_invitee text;
    v_denial text;
    v_answer text;
BEGIN
    IF COALESCE(cardinality(p_invitees), 0) = 0 OR array_position(p_invitees, NULL) IS NOT NULL THEN
        RAISE EXCEPTION 'invitees_required' USING ERRCODE = '22023';
    END IF;
    IF p_chat_id IS NOT NULL THEN
        SELECT c.* INTO v_chat FROM chat.chats t JOIN chat.chats c ON c.id = CASE WHEN t.kind = 'topic' THEN t.source_chat_id ELSE t.id END
         WHERE t.id = p_chat_id;
        IF chat.is_chat_member(v_chat.id, v_actor) IS NOT TRUE AND NOT EXISTS (
            SELECT 1 FROM identity.users u WHERE u.id = v_actor AND u.type = 'agent' AND chat.is_chat_member(v_chat.id, u.owner_user_id)) THEN
            RAISE EXCEPTION 'actor_not_member' USING ERRCODE = '42501';
        END IF;
        IF '*' = ANY (p_invitees) AND NOT v_chat.allow_member_invite AND NOT chat.group_is_manager(v_chat.id, v_actor) THEN
            RAISE EXCEPTION 'member_invite_disabled' USING ERRCODE = '42501';
        END IF;
    END IF;
    FOREACH v_invitee IN ARRAY p_invitees LOOP
        CONTINUE WHEN v_invitee IN ('*', 'agent');
        v_denial := CASE
            WHEN p_chat_id IS NOT NULL THEN chat.group_add_denial(v_chat.id, v_invitee, v_actor, false)
            WHEN chat.is_agent_user(v_invitee) AND NOT chat.group_related(v_actor, v_invitee) THEN 'agent_not_owned' END;
        IF v_denial <> 'agent_join_requires_manager' THEN RAISE EXCEPTION '%', v_denial USING ERRCODE = '42501'; END IF;
    END LOOP;
    v_answer := hooks.invite_policy(v_chat.id, v_actor, p_invitees);
    IF v_answer <> 'confirm' THEN RETURN jsonb_build_object('answer', v_answer); END IF;
    RETURN (SELECT jsonb_build_object('answer', v_answer,
            'own_agents', COALESCE(jsonb_agg(jsonb_build_object('id', a.agent_user_id, 'display_name', a.display_name)
                ORDER BY a.display_name, a.agent_user_id) FILTER (WHERE a.owner_user_id = auth.uid()::text), '[]'::jsonb),
            'others_agents', COALESCE(bool_or(a.owner_user_id IS DISTINCT FROM auth.uid()::text), false))
        FROM chat.unsandboxed_agents(v_chat.id, p_invitees) a);
END;
$$;
REVOKE ALL ON FUNCTION chat.check_invite_policy_as(text, text[], text) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION chat.check_invite_policy_as(text, text[], text) TO authenticated;

DELETE FROM gugu_install.releases WHERE version = '20261225135000_invite_policy_present_members';
COMMIT;
