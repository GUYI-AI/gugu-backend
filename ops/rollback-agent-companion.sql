-- Takes 20270101003900_agent_companion back: the rules read the agent's owner again and the record is gone.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL search_path = pg_catalog;
SELECT pg_advisory_xact_lock(hashtextextended('gugu:foundation-install:v1', 0));
DO $order$
BEGIN
    IF (SELECT max(version) FROM gugu_install.releases WHERE version <> 'foundation-v1')
        IS DISTINCT FROM '20270101003900_agent_companion' THEN
        RAISE EXCEPTION 'Rollback requires 20270101003900_agent_companion as the latest release';
    END IF;
END $order$;

CREATE FUNCTION pg_temp.agent_companion_patch(p_fn regprocedure, p_from text, p_to text) RETURNS void
LANGUAGE plpgsql AS $$
DECLARE definition text := pg_get_functiondef(p_fn); acl aclitem[]; permission record;
BEGIN
    IF length(definition) - length(replace(definition, p_from, '')) <> length(p_from) THEN
        RAISE EXCEPTION 'agent companion: % does not read as expected at: %', p_fn, p_from;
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

SELECT pg_temp.agent_companion_patch('chat.decide_group_join(text,boolean,text)',
$from$NOT chat.is_chat_member(v_req.chat_id, COALESCE(chat_private.account_of(v_req.requested_by_user_id), v_agent_owner)) THEN$from$,
$to$NOT chat.is_chat_member(v_req.chat_id, v_agent_owner) THEN$to$);
SELECT pg_temp.agent_companion_patch('chat.create_topic(text,text,text,text[],text,text)',
$from$IF v_actor_is_agent THEN v_actor_owner := chat_private.agent_companion(p_source_chat_id, v_actor); END IF;
    v_owner_in_source := COALESCE(v_actor_is_agent, false)$from$,
$to$v_owner_in_source := COALESCE(v_actor_is_agent, false)$to$);
SELECT pg_temp.agent_companion_patch('chat.enroll_topic_agent_owner()',
$from$SELECT chat_private.agent_companion(NEW.chat_id, id) INTO v_owner FROM identity.users WHERE id = NEW.user_id AND type = 'agent';$from$,
$to$SELECT owner_user_id INTO v_owner FROM identity.users WHERE id = NEW.user_id AND type = 'agent';$to$);
SELECT pg_temp.agent_companion_patch('chat.leave_topics_of_source_line()',
$from$AND a.type = 'agent' AND chat_private.agent_companion(OLD.chat_id, a.id) = OLD.user_id;$from$,
$to$AND a.type = 'agent' AND a.owner_user_id = OLD.user_id;$to$);

DROP FUNCTION pg_temp.agent_companion_patch(regprocedure, text, text);
DROP FUNCTION chat_private.record_agent_admitter() CASCADE; -- and its trigger
DROP FUNCTION chat_private.agent_companion(text, text);
DROP FUNCTION chat_private.account_of(text);
ALTER TABLE chat.chat_members DROP COLUMN admitted_by;
DELETE FROM gugu_install.releases WHERE version = '20270101003900_agent_companion';
NOTIFY pgrst, 'reload schema';
COMMIT;
