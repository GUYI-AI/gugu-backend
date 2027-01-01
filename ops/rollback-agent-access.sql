-- Takes 20270101003500_agent_access back: each function compares the agent's owner itself again and the hook is gone.
-- An extension that replaced hooks.agent_access must be rolled back first; what it allowed is refused afterwards.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL search_path = pg_catalog;
SELECT pg_advisory_xact_lock(hashtextextended('gugu:foundation-install:v1', 0));
DO $order$
BEGIN
    IF (SELECT max(version) FROM gugu_install.releases WHERE version <> 'foundation-v1')
        IS DISTINCT FROM '20270101003500_agent_access' THEN
        RAISE EXCEPTION 'Rollback requires 20270101003500_agent_access as the latest release';
    END IF;
END $order$;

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

SELECT pg_temp.agent_access_patch('identity.reject_friend_request_by_id(text)',
$from$AND chat_private.may_manage_agent(v_me, u.id)$from$,
$to$AND u.owner_user_id = v_me$to$);
SELECT pg_temp.agent_access_patch('identity.rotate_bot_token(text)',
$from$chat_private.may_manage_agent(v_owner, u.id)$from$,
$to$u.owner_user_id = v_owner$to$);
SELECT pg_temp.agent_access_patch('identity.require_own_bot(text)',
$from$chat_private.may_manage_agent((SELECT auth.uid()::text), u.id)$from$,
$to$u.owner_user_id = (SELECT auth.uid()::text)$to$);
SELECT pg_temp.agent_access_patch('chat.remove_group_member_as(text,text,text)',
$from$AND chat_private.may_manage_agent(v_actor, id)) INTO v_owned$from$,
$to$AND owner_user_id = v_actor) INTO v_owned$to$);
SELECT pg_temp.agent_access_patch('chat.set_agent_listen_mode_as(text,text,text,text)',
$from$(chat_private.may_manage_agent(v_actor, a.id) AND v_owner_may)$from$,
$to$(h.id = v_actor AND v_owner_may)$to$);
SELECT pg_temp.agent_access_patch('identity.archive_user(text,boolean)',
$from$(u.type = 'agent' AND chat_private.may_manage_agent(caller, u.id)))$from$,
$to$(u.type = 'agent' AND u.owner_user_id = caller))$to$);
SELECT pg_temp.agent_access_patch('identity.archive_user(text,boolean)',
$from$AND chat_private.may_manage_agent(caller, u.id) AND u.removed_at IS NULL$from$,
$to$AND u.owner_user_id = caller AND u.removed_at IS NULL$to$);
SELECT pg_temp.agent_access_patch('identity.remove_owned_agent(text)',
$from$AND chat_private.may_manage_agent(auth.uid()::text, u.id)$from$,
$to$AND u.owner_user_id = auth.uid()::text$to$);
SELECT pg_temp.agent_access_patch('identity.set_agent_model_selection(text,jsonb)',
$from$AND chat_private.may_manage_agent((SELECT auth.uid()::text), id)$from$,
$to$AND owner_user_id = (SELECT auth.uid()::text)$to$);
SELECT pg_temp.agent_access_patch('identity.set_agent_desired_status(text,text)',
$from$AND chat_private.may_manage_agent((SELECT auth.uid()::text), id)$from$,
$to$AND owner_user_id = (SELECT auth.uid()::text)$to$);
SELECT pg_temp.agent_access_patch('identity.search_users(text)',
$from$(u.type <> 'agent' OR u.id IN (SELECT a.agent_id FROM hooks.agent_access(v_me, NULL) a
                                    WHERE a.access IN ('use', 'manage')))$from$,
$to$(u.type <> 'agent' OR u.owner_user_id = v_me)$to$);
SELECT pg_temp.agent_access_patch('chat.get_or_create_dm(text)',
$from$AND NOT chat_private.may_use_agent(v_current_user_id, u.id)$from$,
$to$AND u.owner_user_id IS DISTINCT FROM v_current_user_id$to$);
SELECT pg_temp.agent_access_patch('chat.request_group_invitation_as_v2(text,text,text,text,boolean)',
$from$NOT chat_private.may_use_agent(auth.uid()::text, v_target.id)$from$,
$to$v_target.owner_user_id IS DISTINCT FROM auth.uid()::text$to$);
SELECT pg_temp.agent_access_patch('chat.add_group_agent_v2(text,text,text,text,boolean,text,boolean)',
$from$AND chat_private.may_use_agent(auth.uid()::text, id)) THEN RAISE EXCEPTION 'agent_not_owned'$from$,
$to$AND owner_user_id = auth.uid()::text) THEN RAISE EXCEPTION 'agent_not_owned'$to$);
SELECT pg_temp.agent_access_patch('chat.group_related(text,text)',
$from$(t.type = 'agent' AND chat_private.may_use_agent(a.id, t.id))$from$,
$to$(t.type = 'agent' AND t.owner_user_id = a.id)$to$);

DROP FUNCTION pg_temp.agent_access_patch(regprocedure, text, text);
DROP FUNCTION chat_private.may_use_agent(text, text);
DROP FUNCTION chat_private.may_manage_agent(text, text);
DROP FUNCTION hooks.agent_access(text, text);
DELETE FROM gugu_install.releases WHERE version = '20270101003500_agent_access';
COMMIT;
