-- An agent never sits in a group alone: one person answers for its seat there. They leave, it leaves; it joins a topic,
-- they join with it. That person was always read as the agent's owner. The seat now records who put the agent in, and
-- those rules read the record. Only the owner can put an agent into a group today, so nothing changes for anyone.
-- Topics use the record of the group they grew from. Private chats record nothing: there it stays the owner.
-- Rollback: ops/rollback-agent-companion.sql
SET LOCAL lock_timeout = '5s';

ALTER TABLE chat.chat_members ADD COLUMN admitted_by text;
GRANT SELECT (admitted_by) ON chat.chat_members TO authenticated;

-- Seats that exist were put there by their owner. Nothing a client shows changes, so no revision is published for them.
ALTER TABLE chat.chat_members DISABLE TRIGGER chat_members_publish_account_revision;
UPDATE chat.chat_members m SET admitted_by = a.owner_user_id
  FROM identity.users a, chat.chats c
 WHERE a.id = m.user_id AND a.type = 'agent' AND c.id = m.chat_id AND c.kind = 'group';
ALTER TABLE chat.chat_members ENABLE TRIGGER chat_members_publish_account_revision;

-- The person an identity acts for: an agent's owner, otherwise the identity itself.
CREATE FUNCTION chat_private.account_of(p_identity text) RETURNS text
LANGUAGE sql STABLE SET search_path = pg_catalog
AS $$
    SELECT CASE WHEN u.type = 'agent' THEN u.owner_user_id ELSE u.id END FROM identity.users u WHERE u.id = p_identity
$$;
REVOKE ALL ON FUNCTION chat_private.account_of(text) FROM PUBLIC, anon, authenticated, service_role;

-- Who answers for an agent in a chat: whoever put it into the group (a topic asks its source group), else its owner.
CREATE FUNCTION chat_private.agent_companion(p_chat_id text, p_agent_id text) RETURNS text
LANGUAGE sql STABLE SET search_path = pg_catalog
AS $$
    SELECT COALESCE(
        (SELECT seat.admitted_by FROM chat.chats c
           JOIN chat.chat_members seat ON seat.chat_id = COALESCE(c.source_chat_id, c.id) AND seat.user_id = p_agent_id
          WHERE c.id = p_chat_id),
        (SELECT u.owner_user_id FROM identity.users u WHERE u.id = p_agent_id AND u.type = 'agent'))
$$;
REVOKE ALL ON FUNCTION chat_private.agent_companion(text, text) FROM PUBLIC, anon, authenticated, service_role;

-- Every way into a group is an insert of a seat, so it is recorded here: for a request awaiting approval the person
-- who asked, otherwise the caller if the agent is one they may bring in (chat.group_related), otherwise the owner. A
-- seat written by anyone else, such as a server process that still carries a person's session, is the owner's.
CREATE FUNCTION chat_private.record_agent_admitter() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog
AS $$
BEGIN
    IF NEW.admitted_by IS NULL AND EXISTS (SELECT 1 FROM chat.chats c WHERE c.id = NEW.chat_id AND c.kind = 'group')
       AND EXISTS (SELECT 1 FROM identity.users u WHERE u.id = NEW.user_id AND u.type = 'agent') THEN
        NEW.admitted_by := COALESCE(
            (SELECT chat_private.account_of(r.requested_by_user_id) FROM chat.group_join_requests r
              WHERE r.chat_id = NEW.chat_id AND r.requester_user_id = NEW.user_id AND r.status = 'pending'),
            CASE WHEN chat.group_related((SELECT auth.uid()::text), NEW.user_id) THEN (SELECT auth.uid()::text) END,
            chat_private.account_of(NEW.user_id));
    END IF;
    RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION chat_private.record_agent_admitter() FROM PUBLIC, anon, authenticated, service_role;
CREATE TRIGGER chat_members_record_agent_admitter BEFORE INSERT ON chat.chat_members
    FOR EACH ROW EXECUTE FUNCTION chat_private.record_agent_admitter();

-- Replaces one fragment of the installed definition, so what other releases put into the function stays. The function
-- keeps its grants, which replacing it revokes (gg_revoke_public_execute_on_functions).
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

-- A person leaves a group or a topic: the agents they answer for there leave with them.
SELECT pg_temp.agent_companion_patch('chat.leave_topics_of_source_line()',
$from$AND a.type = 'agent' AND a.owner_user_id = OLD.user_id;$from$,
$to$AND a.type = 'agent' AND chat_private.agent_companion(OLD.chat_id, a.id) = OLD.user_id;$to$);
-- An agent is seated in a topic: the person who answers for it is seated with it.
SELECT pg_temp.agent_companion_patch('chat.enroll_topic_agent_owner()',
$from$SELECT owner_user_id INTO v_owner FROM identity.users WHERE id = NEW.user_id AND type = 'agent';$from$,
$to$SELECT chat_private.agent_companion(NEW.chat_id, id) INTO v_owner FROM identity.users WHERE id = NEW.user_id AND type = 'agent';$to$);
-- An agent opens a topic: the same person is seated. Checked after the caller is allowed to act as the agent.
SELECT pg_temp.agent_companion_patch('chat.create_topic(text,text,text,text[],text,text)',
$from$v_owner_in_source := COALESCE(v_actor_is_agent, false)$from$,
$to$IF v_actor_is_agent THEN v_actor_owner := chat_private.agent_companion(p_source_chat_id, v_actor); END IF;
    v_owner_in_source := COALESCE(v_actor_is_agent, false)$to$);
-- A manager approves an agent's request to join: the person who will answer for it must still be in the group.
SELECT pg_temp.agent_companion_patch('chat.decide_group_join(text,boolean,text)',
$from$NOT chat.is_chat_member(v_req.chat_id, v_agent_owner) THEN$from$,
$to$NOT chat.is_chat_member(v_req.chat_id, COALESCE(chat_private.account_of(v_req.requested_by_user_id), v_agent_owner)) THEN$to$);

DROP FUNCTION pg_temp.agent_companion_patch(regprocedure, text, text);
