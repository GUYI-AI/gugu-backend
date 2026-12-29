-- Rollback of 20261226185400_invite_policy_exposed.sql: an agent adding an agent is refused again, whoever is in the
-- group, and a group holding an agent that is not sandboxed is asked about at every addition.
BEGIN;
SET LOCAL lock_timeout = '5s';
SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('gugu:foundation-install:v1', 0));
DO $order$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM gugu_install.releases WHERE version = '20261226185400_invite_policy_exposed')
       OR EXISTS (SELECT 1 FROM gugu_install.releases WHERE version <> 'foundation-v1' AND version > '20261226185400_invite_policy_exposed') THEN
        RAISE EXCEPTION '20261226185400_invite_policy_exposed rollback requires its release and no later release';
    END IF;
END $order$;

CREATE OR REPLACE FUNCTION chat.invite_policy_default(p_chat_id text, p_actor text, p_invitees text[], p_rule_on boolean) RETURNS text
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path TO ''
AS $$
DECLARE
    -- A topic's people come from its source group, so the addition is judged there.
    v_chat text := COALESCE((SELECT c.source_chat_id FROM chat.chats c WHERE c.id = p_chat_id AND c.kind = 'topic'), p_chat_id);
    v_actor identity.users%ROWTYPE;
    v_new text[];
BEGIN
    IF p_rule_on IS NOT TRUE THEN RETURN 'allow'; END IF;
    SELECT * INTO STRICT v_actor FROM identity.users WHERE id = p_actor;
    v_new := ARRAY(
        SELECT DISTINCT i.id FROM unnest(p_invitees) AS i(id)
         WHERE NOT EXISTS (SELECT 1 FROM chat.active_members m WHERE m.chat_id = v_chat AND m.user_id = i.id));
    IF cardinality(v_new) = 0 THEN RETURN 'allow'; END IF;
    IF v_actor.type = 'agent' AND EXISTS (
        SELECT 1 FROM unnest(v_new) AS i(id) LEFT JOIN identity.users u ON u.id = i.id
         WHERE i.id <> p_actor AND (i.id = 'agent' OR u.type = 'agent')) THEN
        RETURN 'refuse';
    END IF;
    IF EXISTS (
        SELECT 1
          FROM (SELECT m.user_id FROM chat.active_members m WHERE m.chat_id = v_chat
                UNION SELECT unnest(v_new)) seat
          JOIN identity.users u ON u.id = seat.user_id -- 'agent' has no row, and is the actor's own
         WHERE COALESCE(u.owner_user_id, u.id) IS DISTINCT FROM COALESCE(v_actor.owner_user_id, v_actor.id))
       AND chat.has_unsandboxed_agent(v_chat, v_new) THEN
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
    IF v_answer = 'refuse' THEN
        RAISE EXCEPTION '沙盒规则不允许智能体拉智能体 / The sandbox rule does not let an agent add another agent (invite_refused_agent_to_agent)'
            USING ERRCODE = '42501';
    END IF;
    IF v_answer IS DISTINCT FROM 'confirm' THEN
        RAISE EXCEPTION 'hooks.invite_policy must answer allow, confirm or refuse' USING ERRCODE = '22004';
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

DELETE FROM gugu_install.releases WHERE version = '20261226185400_invite_policy_exposed';
NOTIFY pgrst, 'reload schema';
COMMIT;
