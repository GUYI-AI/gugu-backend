-- The sandbox rule asks one thing about an addition: does it put an agent that is not sandboxed in front of somebody
-- else? Either such an agent comes in where somebody else is, or somebody else comes in where such an agent is. The answer
-- is then confirm, and only a person can confirm, so an agent or a program adding is told no. Any other addition is let
-- in, whoever makes it: a sandboxed agent, or anything into a group of one's own. The separate refusal of an agent adding
-- an agent is gone, and with it the 'refuse' answer of hooks.invite_policy. A group already holding both is not asked
-- about again when what comes in is a sandboxed agent or one's own. Rollback: ops/rollback-invite-policy-exposed.sql
SET LOCAL lock_timeout = '5s';

CREATE OR REPLACE FUNCTION chat.invite_policy_default(p_chat_id text, p_actor text, p_invitees text[], p_rule_on boolean) RETURNS text
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path TO ''
AS $$
DECLARE
    -- A topic's people come from its source group, so the addition is judged there.
    v_chat text := COALESCE((SELECT c.source_chat_id FROM chat.chats c WHERE c.id = p_chat_id AND c.kind = 'topic'), p_chat_id);
    v_account text;
    v_new text[];
    v_others text[];
BEGIN
    IF p_rule_on IS NOT TRUE THEN RETURN 'allow'; END IF;
    SELECT COALESCE(u.owner_user_id, u.id) INTO STRICT v_account FROM identity.users u WHERE u.id = p_actor;
    v_new := ARRAY(
        SELECT DISTINCT i.id FROM unnest(p_invitees) AS i(id)
         WHERE NOT EXISTS (SELECT 1 FROM chat.active_members m WHERE m.chat_id = v_chat AND m.user_id = i.id));
    -- Those of another account, once the new ones are in. 'agent' (not created yet) has no row, and is the adder's own.
    v_others := ARRAY(
        SELECT u.id
          FROM (SELECT m.user_id FROM chat.active_members m WHERE m.chat_id = v_chat
                UNION SELECT unnest(v_new)) seat
          JOIN identity.users u ON u.id = seat.user_id
         WHERE COALESCE(u.owner_user_id, u.id) IS DISTINCT FROM v_account);
    -- With no chat, has_unsandboxed_agent looks at those coming in alone.
    IF (cardinality(v_others) > 0 AND chat.has_unsandboxed_agent(NULL, v_new))
       OR (v_others && v_new AND chat.has_unsandboxed_agent(v_chat, v_new)) THEN
        RETURN 'confirm';
    END IF;
    RETURN 'allow';
END;
$$;
REVOKE ALL ON FUNCTION chat.invite_policy_default(text, text, text[], boolean) FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION chat.require_invite_policy(p_chat_id text, p_actor text, p_invitees text[], p_confirmed boolean) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO ''
AS $$
DECLARE v_answer text := hooks.invite_policy(p_chat_id, p_actor, p_invitees);
BEGIN
    IF v_answer = 'allow' THEN RETURN; END IF;
    IF v_answer IS DISTINCT FROM 'confirm' THEN
        RAISE EXCEPTION 'hooks.invite_policy must answer allow or confirm' USING ERRCODE = '22004';
    END IF;
    IF p_actor IS DISTINCT FROM auth.uid()::text THEN
        RAISE EXCEPTION '需要主人在咕咕里亲自添加 / Your owner has to add them in Gugu (invite_confirmation_required)'
            USING ERRCODE = '42501';
    END IF;
    IF p_confirmed IS NOT TRUE THEN
        RAISE EXCEPTION '沙盒规则已开启，请更新咕咕后再拉人 / Sandbox rule is on: update Gugu to add members (invite_confirmation_required)'
            USING ERRCODE = '42501';
    END IF;
END;
$$;
REVOKE ALL ON FUNCTION chat.require_invite_policy(text, text, text[], boolean) FROM PUBLIC, anon, authenticated, service_role;
