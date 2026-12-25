-- The sandbox rule: a person who turned it on is asked before an addition leaves a group holding both somebody else and
-- an agent that is not sandboxed, and their agents cannot add other agents. It is judged only while someone is being
-- added; nothing here restricts a group's members. Off unless the account sets sandbox_rule.
--
-- hooks.invite_policy(chat, actor, invitees) answers allow, confirm or refuse, and an extension may replace it.
-- Besides user ids, invitees may hold '*' (whoever opens an invitation link) and 'agent' (an agent not created yet).
-- The _v2 functions carry the person's confirmation. The functions they replace keep their signatures and pass none, so
-- an older client is refused instead of adding silently. Rollback: ops/rollback-invite-policy.sql
SET LOCAL lock_timeout = '5s';

CREATE TABLE chat_private.invite_policy_predecessor (signature text PRIMARY KEY, definition text NOT NULL, acl aclitem[] NOT NULL);
REVOKE ALL ON chat_private.invite_policy_predecessor FROM PUBLIC, anon, authenticated, service_role;
INSERT INTO chat_private.invite_policy_predecessor
SELECT f.signature, pg_get_functiondef(p.oid), COALESCE(p.proacl, acldefault('f', p.proowner))
  FROM unnest(ARRAY[
    'chat.add_group_agent(text,text,text,text,boolean,text)',
    'chat.request_group_invitation_as(text,text,text,text)',
    'identity.create_group_bot(text,text,text)',
    'identity.provision_agent_in_chat(uuid,text,text,text,text,text,text,boolean)',
    'identity.provision_taskpage_agent(uuid,text,text,text,text,text,text,text,text,text)']) AS f(signature)
  JOIN pg_proc p ON p.oid = f.signature::regprocedure;

-- What each computer said when it last started the agent; only the row of the agent's own computer counts. Kept per
-- computer, a late report from the one an agent moved away from changes nothing, and their clocks are never compared.
-- No row: never reported, so not sandboxed.
CREATE TABLE identity.agent_sandbox_reports (
    agent_user_id text NOT NULL REFERENCES identity.users(id) ON DELETE CASCADE,
    device_id text NOT NULL REFERENCES identity.gugu_devices(device_id) ON DELETE CASCADE,
    launch_seq bigint NOT NULL,
    sandboxed boolean NOT NULL,
    reported_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (agent_user_id, device_id)
);
CREATE INDEX agent_sandbox_reports_device_idx ON identity.agent_sandbox_reports (device_id);
ALTER TABLE identity.agent_sandbox_reports ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON identity.agent_sandbox_reports FROM PUBLIC, anon, authenticated, service_role;

-- p_launch_seq grows with every start on that computer, so a report overtaken by a later start's is dropped. True: what
-- is kept is this start's; false: a later start has already reported.
CREATE FUNCTION identity.report_agent_sandbox(p_agent_user_id text, p_device_id text, p_launch_seq bigint, p_sandboxed boolean) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO ''
AS $$
BEGIN
    IF identity.can_write_agent_runtime_state(p_agent_user_id) IS NOT TRUE THEN
        RAISE EXCEPTION 'agent_not_owned' USING ERRCODE = '42501';
    END IF;
    IF NOT EXISTS (SELECT 1 FROM identity.gugu_devices d WHERE d.device_id = p_device_id AND d.user_id = auth.uid()) THEN
        RAISE EXCEPTION 'device_not_owned' USING ERRCODE = '42501';
    END IF;
    INSERT INTO identity.agent_sandbox_reports AS r (agent_user_id, device_id, launch_seq, sandboxed)
    VALUES (p_agent_user_id, p_device_id, p_launch_seq, p_sandboxed)
    ON CONFLICT (agent_user_id, device_id) DO UPDATE
        SET launch_seq = EXCLUDED.launch_seq, sandboxed = EXCLUDED.sandboxed, reported_at = now()
        WHERE r.launch_seq <= EXCLUDED.launch_seq;
    RETURN FOUND;
END;
$$;
REVOKE ALL ON FUNCTION identity.report_agent_sandbox(text, text, bigint, boolean) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION identity.report_agent_sandbox(text, text, bigint, boolean) TO authenticated;

-- Whose switch counts: the account behind the actor, an agent's owner included.
CREATE FUNCTION identity.sandbox_rule_on(p_actor text) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO ''
AS $$
    SELECT COALESCE((
        SELECT s.config -> 'sandbox_rule' = 'true'::jsonb
          FROM identity.users u
          JOIN identity.user_settings s ON s.user_id = COALESCE(u.owner_user_id, u.id) AND s.scope = 'user'
         WHERE u.id = p_actor), false);
$$;
REVOKE ALL ON FUNCTION identity.sandbox_rule_on(text) FROM PUBLIC, anon, authenticated, service_role;

-- A group's agents that are not sandboxed once the invitees are in, those awaiting approval included.
CREATE FUNCTION chat.unsandboxed_agents(p_chat_id text, p_invitees text[]) RETURNS TABLE(agent_user_id text, owner_user_id text, display_name text)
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

CREATE FUNCTION chat.has_unsandboxed_agent(p_chat_id text, p_invitees text[]) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO ''
AS $$ SELECT COALESCE('agent' = ANY (p_invitees), false) OR EXISTS (SELECT 1 FROM chat.unsandboxed_agents(p_chat_id, p_invitees)) $$;
REVOKE ALL ON FUNCTION chat.has_unsandboxed_agent(text, text[]) FROM PUBLIC, anon, authenticated, service_role;

CREATE FUNCTION chat.invite_policy_default(p_chat_id text, p_actor text, p_invitees text[], p_rule_on boolean) RETURNS text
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

CREATE FUNCTION hooks.invite_policy(p_chat_id text, p_actor text, p_invitees text[]) RETURNS text
LANGUAGE sql STABLE SET search_path TO 'pg_catalog'
AS $$ SELECT chat.invite_policy_default(p_chat_id, p_actor, p_invitees, identity.sandbox_rule_on(p_actor)) $$;
REVOKE ALL ON FUNCTION hooks.invite_policy(text, text, text[]) FROM PUBLIC, anon, authenticated, service_role;

-- Every addition passes here once its ordinary permission checks have, with the group's row locked. Only a person can
-- confirm: an agent passing p_confirmed is still told to ask its owner. Older clients show the text as it is, in either
-- language's interface, so it is written in both.
CREATE FUNCTION chat.require_invite_policy(p_chat_id text, p_actor text, p_invitees text[], p_confirmed boolean) RETURNS void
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

-- What an addition would be answered, for the client to ask the person first. p_chat_id NULL: a group not created yet.
-- A group the actor could not add to is refused, never answered. With confirm it names the caller's own agents that are
-- not sandboxed; of other people's it says only that there are some.
CREATE FUNCTION chat.check_invite_policy_as(p_chat_id text, p_invitees text[], p_as_user_id text) RETURNS jsonb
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

CREATE FUNCTION chat.add_group_agent_v2(p_chat_id text, p_agent_user_id text, p_message text, p_as_user_id text, p_as_task boolean DEFAULT false, p_listen_mode text DEFAULT NULL, p_confirmed boolean DEFAULT false)
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO ''
AS $$
DECLARE
    v_actor TEXT := chat.require_group_actor(p_as_user_id);
    v_denial TEXT;
    v_request TEXT;
    v_source TEXT;
    v_result JSONB;
BEGIN
    p_listen_mode := COALESCE(p_listen_mode, CASE WHEN identity.is_bot(p_agent_user_id) THEN 'passive' ELSE 'active' END);
    IF NOT EXISTS (SELECT 1 FROM identity.users WHERE id = p_agent_user_id AND type = 'agent'
                   AND owner_user_id = auth.uid()::text) THEN RAISE EXCEPTION 'agent_not_owned'; END IF;
    SELECT c.source_chat_id INTO v_source FROM chat.chats c WHERE c.id = p_chat_id AND c.kind = 'topic';
    IF v_source IS NOT NULL AND NOT chat.is_chat_member(v_source, p_agent_user_id) THEN
        -- The same normal admission, approval and capacity rules apply first.
        v_result := chat.add_group_agent_v2(v_source, p_agent_user_id, p_message, v_actor, p_as_task, p_listen_mode, p_confirmed);
        IF v_result->>'status' NOT IN ('joined','already_member') THEN RETURN v_result; END IF;
    END IF;
    PERFORM chat.lock_lines(ARRAY[p_chat_id]); -- @@@line-first: the line before the chats row (gugu-dev#2284)
    PERFORM 1 FROM chat.chats WHERE id = p_chat_id FOR UPDATE;
    v_denial := chat.group_add_denial(p_chat_id, p_agent_user_id, v_actor);
    IF v_denial <> 'agent_join_requires_manager' THEN RAISE EXCEPTION '%', v_denial; END IF;
    IF chat.is_chat_member(p_chat_id, p_agent_user_id) THEN
        RETURN jsonb_build_object('status', 'already_member', 'chat_id', p_chat_id);
    END IF;
    PERFORM chat.require_invite_policy(p_chat_id, v_actor, ARRAY[p_agent_user_id], p_confirmed);
    IF v_denial IS NOT NULL THEN
        v_request := chat.queue_agent_join_request(p_chat_id, p_agent_user_id, v_actor, p_message);
        RETURN jsonb_build_object('status', 'pending_approval', 'request_id', v_request, 'chat_id', p_chat_id);
    END IF;
    PERFORM chat.insert_group_member(p_chat_id, p_agent_user_id, p_listen_mode, NOT p_as_task);
    RETURN jsonb_build_object('status', 'joined', 'chat_id', p_chat_id);
END;
$$;
REVOKE ALL ON FUNCTION chat.add_group_agent_v2(text, text, text, text, boolean, text, boolean) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION chat.add_group_agent_v2(text, text, text, text, boolean, text, boolean) TO authenticated;

CREATE OR REPLACE FUNCTION chat.add_group_agent(p_chat_id text, p_agent_user_id text, p_message text, p_as_user_id text, p_as_task boolean DEFAULT false, p_listen_mode text DEFAULT NULL)
RETURNS jsonb
LANGUAGE sql SECURITY DEFINER SET search_path TO ''
AS $$ SELECT chat.add_group_agent_v2(p_chat_id, p_agent_user_id, p_message, p_as_user_id, p_as_task, p_listen_mode, false) $$;
REVOKE ALL ON FUNCTION chat.add_group_agent(text, text, text, text, boolean, text) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION chat.add_group_agent(text, text, text, text, boolean, text) TO authenticated, service_role;

CREATE FUNCTION chat.request_group_invitation_as_v2(p_chat_id text, p_invitee_user_id text, p_message text, p_as_user_id text, p_confirmed boolean DEFAULT false)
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
    IF chat.group_related(v_actor,v_target.id) THEN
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

CREATE OR REPLACE FUNCTION chat.request_group_invitation_as(p_chat_id text, p_invitee_user_id text, p_message text, p_as_user_id text)
RETURNS jsonb
LANGUAGE sql SECURITY DEFINER SET search_path TO ''
AS $$ SELECT chat.request_group_invitation_as_v2(p_chat_id, p_invitee_user_id, p_message, p_as_user_id, false) $$;
REVOKE ALL ON FUNCTION chat.request_group_invitation_as(text, text, text, text) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION chat.request_group_invitation_as(text, text, text, text) TO authenticated;

CREATE FUNCTION identity.create_group_bot_v2(p_chat_id text, p_display_name text, p_origin text DEFAULT NULL, p_confirmed boolean DEFAULT false)
RETURNS TABLE(agent_user_id text, gugu_number integer, token text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO ''
AS $$
DECLARE
    v_owner text := (SELECT auth.uid()::text);
    v_name text := btrim(COALESCE(p_display_name, ''));
    v_bot text := gen_random_uuid()::text;
    v_token text;
BEGIN
    IF v_owner IS NULL THEN RAISE EXCEPTION 'not authenticated' USING ERRCODE = '42501'; END IF;
    IF v_name = '' OR char_length(v_name) > 64 THEN
        RAISE EXCEPTION 'a bot needs a name of 1 to 64 characters' USING ERRCODE = '22023';
    END IF;
    IF NOT EXISTS (SELECT 1 FROM chat.chats c WHERE c.id = p_chat_id AND c.kind = 'group') THEN
        RAISE EXCEPTION 'bots are created in a group' USING ERRCODE = '22023', HINT = 'not_a_group';
    END IF;
    INSERT INTO identity.users (id, type, display_name, owner_user_id, mycel_id)
    VALUES (v_bot, 'agent', v_name, v_owner, nextval('identity.mycel_id_seq'));
    v_token := identity.mint_bot_token(v_bot, p_chat_id);
    UPDATE identity.bot_tokens SET origin = identity.bot_origin(p_origin) WHERE bot_tokens.agent_user_id = v_bot;
    PERFORM chat.add_group_agent_v2(p_chat_id, v_bot, NULL, v_owner, p_confirmed => p_confirmed);
    -- The same notice every new agent gives the installed extensions (20261217100000_principal_hooks).
    PERFORM hooks.agent_born(v_bot, p_chat_id);
    RETURN QUERY SELECT v_bot, u.gugu_number, v_token FROM identity.users u WHERE u.id = v_bot;
END;
$$;
REVOKE ALL ON FUNCTION identity.create_group_bot_v2(text, text, text, boolean) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION identity.create_group_bot_v2(text, text, text, boolean) TO authenticated;

CREATE OR REPLACE FUNCTION identity.create_group_bot(p_chat_id text, p_display_name text, p_origin text DEFAULT NULL)
RETURNS TABLE(agent_user_id text, gugu_number integer, token text)
LANGUAGE sql SECURITY DEFINER SET search_path TO ''
AS $$ SELECT * FROM identity.create_group_bot_v2(p_chat_id, p_display_name, p_origin, false) $$;
REVOKE ALL ON FUNCTION identity.create_group_bot(text, text, text) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION identity.create_group_bot(text, text, text) TO authenticated;

-- Creating an agent in a group is not judged here: the server cannot tell a person's creation, which the client asks
-- about first, from an agent's spawn, which the rule allows. Naming an agent that already exists is an addition.
DO $patch$
DECLARE
    v_oid regprocedure; v_old text; v_from text; v_to text; v_count integer;
BEGIN
    FOR v_oid, v_from, v_to, v_count IN VALUES
        ('identity.provision_agent_in_chat(uuid,text,text,text,text,text,text,boolean)'::regprocedure,
         'chat.add_group_agent(p_chat_id,minted.agent_id::text,NULL,auth.uid()::text,COALESCE(p_as_task,false));',
         'chat.add_group_agent_v2(p_chat_id,minted.agent_id::text,NULL,auth.uid()::text,COALESCE(p_as_task,false),p_confirmed => NOT existing_owned_agent);',
         1),
        ('identity.provision_taskpage_agent(uuid,text,text,text,text,text,text,text,text,text)'::regprocedure,
         'v_denial := chat.group_add_denial(v_target, v_minted.id::text, v_owner);',
         'v_denial := chat.group_add_denial(v_target, v_minted.id::text, v_owner);
            -- No serial was allocated: this agent existed before the call.
            IF v_serial IS NULL AND COALESCE(v_denial, ''agent_join_requires_manager'') = ''agent_join_requires_manager'' THEN
                PERFORM chat.require_invite_policy(v_target, v_owner, ARRAY[v_minted.id::text], false);
            END IF;',
         2)
    LOOP
        v_old := pg_get_functiondef(v_oid);
        IF (length(v_old) - length(replace(v_old, v_from, ''))) / length(v_from) <> v_count THEN
            RAISE EXCEPTION '% does not add its agent where the invite policy expects', v_oid;
        END IF;
        EXECUTE replace(v_old, v_from, v_to);
        EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC, anon, authenticated, service_role', v_oid);
        EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO authenticated', v_oid);
    END LOOP;
END $patch$;
