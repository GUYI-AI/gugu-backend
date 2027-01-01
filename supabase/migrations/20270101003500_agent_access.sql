-- One answer to "what may this person do with this agent": 'use' (find it, bring it into a conversation, open a
-- private chat), 'manage' (use, and change, stop or remove it), or no row (nothing). Here the agent's owner manages
-- it and nobody else may do anything, which is what every caller checked for itself before. An extension may replace
-- the hook. What an account does because the agent runs under it (delivery, sync, sending as it, billing) is not
-- asked here.
-- Rollback: ops/rollback-agent-access.sql
SET LOCAL lock_timeout = '5s';

-- p_agent narrows the answer to one agent; NULL asks for every agent the person has access to, so that a search over
-- many agents asks once. Several rows for one agent are allowed and the widest counts. plpgsql keeps the plan between
-- calls.
CREATE FUNCTION hooks.agent_access(p_person text, p_agent text) RETURNS TABLE (agent_id text, access text)
LANGUAGE plpgsql STABLE SET search_path = pg_catalog
AS $$
BEGIN
    RETURN QUERY SELECT u.id, 'manage'::text FROM identity.users u
      WHERE u.owner_user_id = p_person AND u.type = 'agent' AND (p_agent IS NULL OR u.id = p_agent);
END $$;
REVOKE ALL ON FUNCTION hooks.agent_access(text, text) FROM PUBLIC, anon, authenticated, service_role;

-- Only a row that plainly says 'use' or 'manage' for this agent opens anything.
CREATE FUNCTION chat_private.may_use_agent(p_person text, p_agent text) RETURNS boolean
LANGUAGE plpgsql STABLE SET search_path = pg_catalog
AS $$
BEGIN
    RETURN EXISTS (SELECT 1 FROM hooks.agent_access(p_person, p_agent) a
                    WHERE a.agent_id = p_agent AND a.access IN ('use', 'manage'));
END $$;
REVOKE ALL ON FUNCTION chat_private.may_use_agent(text, text) FROM PUBLIC, anon, authenticated, service_role;

CREATE FUNCTION chat_private.may_manage_agent(p_person text, p_agent text) RETURNS boolean
LANGUAGE plpgsql STABLE SET search_path = pg_catalog
AS $$
BEGIN
    RETURN EXISTS (SELECT 1 FROM hooks.agent_access(p_person, p_agent) a
                    WHERE a.agent_id = p_agent AND a.access = 'manage');
END $$;
REVOKE ALL ON FUNCTION chat_private.may_manage_agent(text, text) FROM PUBLIC, anon, authenticated, service_role;

-- Replaces one comparison in the installed definition, so what other releases put into the function stays. The
-- function keeps its client grants, which replacing it revokes (gg_revoke_public_execute_on_functions).
CREATE FUNCTION pg_temp.agent_access_patch(p_fn regprocedure, p_from text, p_to text) RETURNS void
LANGUAGE plpgsql AS $$
DECLARE definition text := pg_get_functiondef(p_fn); acl aclitem[]; permission record;
BEGIN
    IF length(definition) - length(replace(definition, p_from, '')) <> length(p_from) THEN
        RAISE EXCEPTION 'agent access: % does not read as expected at: %', p_fn, p_from;
    END IF;
    SELECT COALESCE(p.proacl, acldefault('f', p.proowner)) INTO acl FROM pg_proc p WHERE p.oid = p_fn;
    EXECUTE replace(definition, p_from, p_to);
    FOR permission IN SELECT grantee, bool_or(is_grantable) AS grantable
      FROM aclexplode(acl) WHERE privilege_type = 'EXECUTE' GROUP BY grantee LOOP
        EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO %s%s', p_fn,
            CASE WHEN permission.grantee = 0 THEN 'PUBLIC' ELSE quote_ident(pg_get_userbyid(permission.grantee)) END,
            CASE WHEN permission.grantable THEN ' WITH GRANT OPTION' ELSE '' END);
    END LOOP;
END $$;

-- Finding an agent, bringing it into a conversation, opening a private chat with it.
SELECT pg_temp.agent_access_patch('chat.group_related(text,text)',
$from$(t.type = 'agent' AND t.owner_user_id = a.id)$from$,
$to$(t.type = 'agent' AND chat_private.may_use_agent(a.id, t.id))$to$);
SELECT pg_temp.agent_access_patch('chat.add_group_agent_v2(text,text,text,text,boolean,text,boolean)',
$from$AND owner_user_id = auth.uid()::text) THEN RAISE EXCEPTION 'agent_not_owned'$from$,
$to$AND chat_private.may_use_agent(auth.uid()::text, id)) THEN RAISE EXCEPTION 'agent_not_owned'$to$);
SELECT pg_temp.agent_access_patch('chat.request_group_invitation_as_v2(text,text,text,text,boolean)',
$from$v_target.owner_user_id IS DISTINCT FROM auth.uid()::text$from$,
$to$NOT chat_private.may_use_agent(auth.uid()::text, v_target.id)$to$);
SELECT pg_temp.agent_access_patch('chat.get_or_create_dm(text)',
$from$AND u.owner_user_id IS DISTINCT FROM v_current_user_id$from$,
$to$AND NOT chat_private.may_use_agent(v_current_user_id, u.id)$to$);
SELECT pg_temp.agent_access_patch('identity.search_users(text)',
$from$(u.type <> 'agent' OR u.owner_user_id = v_me)$from$,
$to$(u.type <> 'agent' OR u.id IN (SELECT a.agent_id FROM hooks.agent_access(v_me, NULL) a
                                    WHERE a.access IN ('use', 'manage')))$to$);

-- Changing, stopping or removing an agent.
SELECT pg_temp.agent_access_patch('identity.set_agent_desired_status(text,text)',
$from$AND owner_user_id = (SELECT auth.uid()::text)$from$,
$to$AND chat_private.may_manage_agent((SELECT auth.uid()::text), id)$to$);
SELECT pg_temp.agent_access_patch('identity.set_agent_model_selection(text,jsonb)',
$from$AND owner_user_id = (SELECT auth.uid()::text)$from$,
$to$AND chat_private.may_manage_agent((SELECT auth.uid()::text), id)$to$);
SELECT pg_temp.agent_access_patch('identity.remove_owned_agent(text)',
$from$AND u.owner_user_id = auth.uid()::text$from$,
$to$AND chat_private.may_manage_agent(auth.uid()::text, u.id)$to$);
SELECT pg_temp.agent_access_patch('identity.archive_user(text,boolean)',
$from$AND u.owner_user_id = caller AND u.removed_at IS NULL$from$,
$to$AND chat_private.may_manage_agent(caller, u.id) AND u.removed_at IS NULL$to$);
SELECT pg_temp.agent_access_patch('identity.archive_user(text,boolean)',
$from$(u.type = 'agent' AND u.owner_user_id = caller))$from$,
$to$(u.type = 'agent' AND chat_private.may_manage_agent(caller, u.id)))$to$);
SELECT pg_temp.agent_access_patch('chat.set_agent_listen_mode_as(text,text,text,text)',
$from$(h.id = v_actor AND v_owner_may)$from$,
$to$(chat_private.may_manage_agent(v_actor, a.id) AND v_owner_may)$to$);
SELECT pg_temp.agent_access_patch('chat.remove_group_member_as(text,text,text)',
$from$AND owner_user_id = v_actor) INTO v_owned$from$,
$to$AND chat_private.may_manage_agent(v_actor, id)) INTO v_owned$to$);
SELECT pg_temp.agent_access_patch('identity.require_own_bot(text)',
$from$u.owner_user_id = (SELECT auth.uid()::text)$from$,
$to$chat_private.may_manage_agent((SELECT auth.uid()::text), u.id)$to$);
SELECT pg_temp.agent_access_patch('identity.rotate_bot_token(text)',
$from$u.owner_user_id = v_owner$from$,
$to$chat_private.may_manage_agent(v_owner, u.id)$to$);
SELECT pg_temp.agent_access_patch('identity.reject_friend_request_by_id(text)',
$from$AND u.owner_user_id = v_me$from$,
$to$AND chat_private.may_manage_agent(v_me, u.id)$to$);

DROP FUNCTION pg_temp.agent_access_patch(regprocedure, text, text);
