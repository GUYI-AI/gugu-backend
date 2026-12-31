-- Internal operations only. Nothing grants a runtime account a login or a group seat.
-- Apply after managed hosts and the capacity release. Rollback: ops/rollback-managed-groups.sql.
SET LOCAL lock_timeout = '5s';
SET LOCAL search_path = pg_catalog;

-- The caller must authorize the departure and choose a replacement in the same scope.
-- Never authenticate as the departing account: it may already be disabled. The caller
-- locks all affected lines in order before a batch. No interim limit or creator change.
CREATE FUNCTION managed_runtime.handover_group(p_chat text,p_from text,p_to text,p_history_confirmed boolean DEFAULT false)
RETURNS jsonb LANGUAGE plpgsql SET search_path='' AS $$
DECLARE
    prior text;
    successor text;
    creator text;
    joined boolean := false;
BEGIN
    PERFORM chat.lock_lines(ARRAY[p_chat]);
    SELECT creator_user_id INTO creator FROM chat.chats
      WHERE id=p_chat AND kind='group' AND status<>'archived' FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'managed_group_unavailable'; END IF;
    SELECT m.role INTO prior FROM chat.active_members m JOIN identity.users u ON u.id=m.user_id
      WHERE m.chat_id=p_chat AND m.user_id=p_from AND u.type='human' FOR UPDATE OF m;
    IF NOT FOUND OR EXISTS (SELECT 1 FROM managed_runtime.hosts WHERE account_id::text=p_from) THEN
        RAISE EXCEPTION 'managed_member_required' USING ERRCODE='42501';
    END IF;
    IF prior='owner' THEN
        IF creator IS DISTINCT FROM p_from OR p_from=p_to OR p_to IS NULL
           OR NOT EXISTS (
               SELECT 1 FROM identity.users u JOIN auth.users a ON a.id::text=u.id
                WHERE u.id=p_to AND u.type='human' AND identity.user_is_live(u.id)
                  AND identity.account_is_enabled(a.id)
                  AND NOT EXISTS (SELECT 1 FROM managed_runtime.hosts h WHERE h.account_id=a.id)
           ) THEN RAISE EXCEPTION 'managed_invalid_successor' USING ERRCODE='42501'; END IF;
        SELECT role INTO successor FROM chat.active_members WHERE chat_id=p_chat AND user_id=p_to FOR UPDATE;
        IF NOT FOUND THEN
            IF p_history_confirmed IS NOT TRUE THEN
                RAISE EXCEPTION 'managed_history_confirmation_required' USING ERRCODE='42501';
            END IF;
            -- A reservation is bound to this transaction, room and pair of humans.
            IF to_regprocedure('chat_private.reserve_group_replacement(text,text,text)') IS NULL THEN
                RAISE EXCEPTION 'managed_group_replacement_unavailable' USING ERRCODE='55000';
            END IF;
            PERFORM chat_private.reserve_group_replacement(p_chat,p_from,p_to);
            joined := true;
        END IF;
    ELSIF p_to IS NOT NULL THEN
        RAISE EXCEPTION 'managed_not_group_owner' USING ERRCODE='42501';
    END IF;

    -- Existing triggers remove the person's own agents and corresponding topic seats.
    -- The deferred one-human-owner check sees only the final group and its real creator.
    DELETE FROM chat.chat_members WHERE chat_id=p_chat AND user_id=p_from;
    IF prior='owner' THEN
        IF joined THEN PERFORM chat.insert_group_member(p_chat,p_to); END IF;
        UPDATE chat.chat_members SET role='owner'
          WHERE chat_id=p_chat AND user_id=p_to AND chat.is_chat_member(p_chat,p_to);
        IF NOT FOUND THEN RAISE EXCEPTION 'managed_invalid_successor'; END IF;
        UPDATE chat.chats SET creator_user_id=p_to WHERE id=p_chat;
        PERFORM chat.announce_group_management(p_chat,p_from,p_to,'owner');
    END IF;
    UPDATE chat.group_invitations SET status='rejected',updated_at=clock_timestamp()
      WHERE chat_id=p_chat AND status='pending'
        AND p_from IN (inviter_user_id,inviter_account_user_id,invitee_user_id,decision_user_id);
    UPDATE chat.group_join_requests SET status='rejected',updated_at=clock_timestamp()
      WHERE chat_id=p_chat AND status='pending' AND p_from IN (requester_user_id,requested_by_user_id);
    PERFORM chat.announce_group_management(p_chat,p_from,p_from,'left');
    RETURN jsonb_build_object('chat_id',p_chat,'previous_owner_user_id',creator,'owner_user_id',coalesce(p_to,creator),
        'recipient_role',successor,'joined',joined,'removed',p_from);
END $$;

-- Installed policy decides join / remove / admit / invoke / direct. No extension means no access.
CREATE FUNCTION managed_runtime.group_allows(p_scope uuid,p_chat text,p_agent text,p_actor text,p_action text)
RETURNS boolean LANGUAGE sql STABLE SET search_path='' AS $$ SELECT false $$;

-- A seat is authorized only through set_group_agent. Its deferred FK allows the marker
-- to precede the ordinary seat INSERT without relying on any client-settable session state.
CREATE TABLE managed_runtime.group_seats (
    chat_id text NOT NULL,
    agent_id text NOT NULL,
    granted_by text NOT NULL,
    PRIMARY KEY(chat_id,agent_id),
    FOREIGN KEY(chat_id,agent_id) REFERENCES chat.chat_members(chat_id,user_id)
      ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED
);
ALTER TABLE managed_runtime.group_seats ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON managed_runtime.group_seats FROM PUBLIC,anon,authenticated,service_role;

CREATE FUNCTION managed_runtime.guard_group_seat() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE
    room_kind text;
    actor text;
BEGIN
    SELECT kind INTO room_kind FROM chat.chats WHERE id=NEW.chat_id;
    IF room_kind<>'group' THEN RETURN NEW; END IF;
    IF EXISTS (SELECT 1 FROM managed_runtime.agents WHERE agent_id=NEW.user_id) THEN
        IF NEW.role<>'member' OR NOT EXISTS (
            SELECT 1 FROM managed_runtime.group_seats WHERE chat_id=NEW.chat_id AND agent_id=NEW.user_id
        ) THEN RAISE EXCEPTION 'managed_admission_required' USING ERRCODE='42501'; END IF;
        RETURN NEW;
    END IF;
    IF TG_OP='UPDATE' AND OLD.user_id=NEW.user_id AND OLD.chat_id=NEW.chat_id THEN RETURN NEW; END IF;
    -- Link joins, approvals and existing join RPCs all reach this check. Evaluate a
    -- non-managed agent as its owner when checking whether this makes the room external.
    IF EXISTS (SELECT 1 FROM managed_runtime.group_seats WHERE chat_id=NEW.chat_id) THEN
        SELECT coalesce(owner_user_id,id) INTO actor FROM identity.users WHERE id=NEW.user_id;
        IF EXISTS (
            SELECT 1 FROM managed_runtime.group_seats s
            JOIN managed_runtime.agents a ON a.agent_id=s.agent_id
            JOIN managed_runtime.hosts h ON h.account_id=a.account_id
            WHERE s.chat_id=NEW.chat_id AND
                managed_runtime.group_allows(h.scope_id,NEW.chat_id,s.agent_id,actor,'admit') IS NOT TRUE
        ) THEN RAISE EXCEPTION 'managed_external_approval_required' USING ERRCODE='42501'; END IF;
    END IF;
    RETURN NEW;
END $$;
CREATE TRIGGER managed_group_seat BEFORE INSERT OR UPDATE OF chat_id,user_id,role ON chat.chat_members
FOR EACH ROW EXECUTE FUNCTION managed_runtime.guard_group_seat();

CREATE FUNCTION managed_runtime.set_group_agent(p_chat text,p_agent text,p_actor text,p_add boolean)
RETURNS void LANGUAGE plpgsql SET search_path='' AS $$
DECLARE
    host_scope uuid;
    host_account uuid;
    enabled boolean;
    room_status text;
BEGIN
    PERFORM chat.lock_lines(ARRAY[p_chat]);
    SELECT status INTO room_status FROM chat.chats WHERE id=p_chat AND kind='group' FOR UPDATE;
    IF NOT FOUND OR p_add IS NULL OR (p_add AND room_status<>'active') THEN
        RAISE EXCEPTION 'managed_group_unavailable';
    END IF;
    SELECT h.scope_id,h.account_id,h.state='active' AND a.state='active'
      INTO host_scope,host_account,enabled FROM managed_runtime.agents a
      JOIN managed_runtime.hosts h ON h.account_id=a.account_id
      WHERE a.agent_id=p_agent;
    IF NOT FOUND OR NOT EXISTS (
        SELECT 1 FROM identity.users u WHERE u.id=p_actor AND u.type='human' AND identity.user_is_live(u.id)
    ) OR managed_runtime.group_allows(host_scope,p_chat,p_agent,p_actor,CASE WHEN p_add THEN 'join' ELSE 'remove' END)
        IS NOT TRUE THEN RAISE EXCEPTION 'managed_group_forbidden' USING ERRCODE='42501'; END IF;

    IF p_add THEN
        IF enabled IS NOT TRUE OR NOT identity.user_is_live(p_agent)
           OR NOT EXISTS (SELECT 1 FROM identity.users WHERE id=p_agent AND type='agent' AND session_archived_at IS NULL)
           OR NOT EXISTS (
               SELECT 1 FROM chat.active_members WHERE chat_id=p_chat AND user_id=p_actor AND role IN ('owner','admin')
           ) THEN RAISE EXCEPTION 'managed_group_forbidden' USING ERRCODE='42501'; END IF;
        IF EXISTS (
            SELECT 1 FROM chat.active_members m JOIN identity.users u ON u.id=m.user_id
              LEFT JOIN managed_runtime.agents a ON a.agent_id=m.user_id
              LEFT JOIN managed_runtime.hosts h ON h.account_id=a.account_id
              WHERE m.chat_id=p_chat AND h.scope_id IS DISTINCT FROM host_scope
                AND (managed_runtime.group_allows(host_scope,p_chat,p_agent,coalesce(u.owner_user_id,u.id),'admit') IS NOT TRUE
                    OR (h.scope_id IS NOT NULL AND
                        managed_runtime.group_allows(h.scope_id,p_chat,m.user_id,host_account::text,'admit') IS NOT TRUE))
        ) THEN RAISE EXCEPTION 'managed_external_approval_required' USING ERRCODE='42501'; END IF;
        INSERT INTO managed_runtime.group_seats(chat_id,agent_id,granted_by)
          VALUES(p_chat,p_agent,p_actor) ON CONFLICT DO NOTHING;
        PERFORM chat.insert_group_member(p_chat,p_agent,'passive');
    ELSE
        DELETE FROM chat.chat_members WHERE chat_id=p_chat AND user_id=p_agent;
        IF FOUND THEN PERFORM chat.announce_group_management(p_chat,p_actor,p_agent,'removed'); END IF;
    END IF;
END $$;

-- A managed agent joins a topic on its own source seat. Ordinary agents still
-- enroll a human owner exactly as before. The legacy device queue must not also
-- receive work sent to the managed scheduler.
DO $managed$
DECLARE
    topic regprocedure := 'chat.enroll_topic_agent_owner()'::regprocedure;
    delivery regprocedure := 'chat.enqueue_agent_deliver_device_command()'::regprocedure;
    first text := pg_get_functiondef(topic);
    second text := pg_get_functiondef(delivery);
    marker text := '    -- Lock the existing source seat:';
    admitted text := '          WHERE w.message_id = NEW.id';
    clause text := $sql$    IF EXISTS (SELECT 1 FROM managed_runtime.agents WHERE agent_id=NEW.user_id) THEN
        PERFORM 1 FROM chat.active_members m
          WHERE m.chat_id=v_topic.source_chat_id AND m.user_id=NEW.user_id FOR KEY SHARE OF m;
        IF NOT FOUND THEN RAISE EXCEPTION 'managed_source_seat_required' USING ERRCODE='42501'; END IF;
        RETURN NULL;
    END IF;
$sql$;
    omit text := $sql$
            AND NOT EXISTS (SELECT 1 FROM managed_runtime.agents a WHERE a.agent_id=w.agent_user_id)$sql$;
BEGIN
    IF cardinality(string_to_array(first,marker))<>2 OR cardinality(string_to_array(second,admitted))<>2 THEN
        RAISE EXCEPTION 'Unexpected topic or delivery trigger definition';
    END IF;
    EXECUTE replace(first,marker,clause||marker);
    EXECUTE replace(second,admitted,admitted||omit);
END $managed$;

-- These decisions never trust actor, account or audience fields from a message payload.
-- A personal account acting as its own agent does not become a human caller.
CREATE FUNCTION managed_runtime.can_invoke(p_chat text,p_agent text,p_actor text)
RETURNS boolean LANGUAGE sql STABLE SET search_path='' AS $$
    SELECT EXISTS (
        SELECT 1 FROM managed_runtime.agents a
        JOIN managed_runtime.hosts h ON h.account_id=a.account_id
        JOIN identity.users u ON u.id=a.agent_id AND u.owner_user_id=h.account_id::text AND u.device_id=h.device_id
        JOIN chat.chats c ON c.id=p_chat AND c.status='active'
        JOIN chat.chats root ON root.id=coalesce(c.source_chat_id,c.id) AND root.status='active'
        JOIN identity.users actor ON actor.id=p_actor AND actor.type='human'
        WHERE a.agent_id=p_agent AND a.state='active' AND h.state='active'
          AND u.type='agent' AND u.desired_status='online' AND u.session_archived_at IS NULL
          AND identity.user_is_live(a.agent_id) AND identity.user_is_live(actor.id)
          AND NOT managed_runtime.hide_account(actor.id)
          AND chat.is_chat_member(c.id,a.agent_id) AND chat.is_chat_member(c.id,actor.id)
          AND chat.is_chat_member(root.id,a.agent_id) AND chat.is_chat_member(root.id,actor.id)
          AND CASE WHEN root.kind='group' THEN
                EXISTS (SELECT 1 FROM managed_runtime.group_seats s WHERE s.chat_id=root.id AND s.agent_id=p_agent)
                AND managed_runtime.group_allows(h.scope_id,root.id,p_agent,p_actor,'invoke')
            WHEN root.kind IN ('dm','ai') THEN
                managed_runtime.group_allows(h.scope_id,root.id,p_agent,p_actor,'direct')
            ELSE false END
    )
$$;

-- Validate current seats and the original message before dispatch, at lease
-- renewal and again before replying. Re-joining a room cannot revive old work.
CREATE OR REPLACE FUNCTION managed_runtime.can_deliver(p_agent text,p_chat text,p_message text,p_actor uuid)
RETURNS boolean LANGUAGE sql STABLE SET search_path='' AS $$
    SELECT EXISTS (
        SELECT 1 FROM chat.messages m
        JOIN chat.message_agent_wakes w ON w.message_id=m.id AND w.agent_user_id=p_agent
        JOIN chat.active_members s ON s.chat_id=m.chat_id AND s.user_id=p_agent
        JOIN chat.active_members r ON r.chat_id=m.chat_id AND r.user_id=m.sender_user_id
        WHERE m.id=p_message AND m.chat_id=p_chat AND m.sender_user_id=p_actor::text
          AND m.deleted_at IS NULL AND m.retracted_at IS NULL AND m.edited_at IS NULL
          AND m.ingest_seq>s.joined_ingest_seq AND m.ingest_seq>r.joined_ingest_seq
          AND NOT (m.deleted_for_user_ids ? p_agent)
          AND chat.message_visible_to(m.chat_id,m.created_at,m.is_whisper,m.sender_user_id,m.to_user_ids,p_agent)
          AND managed_runtime.can_invoke(p_chat,p_agent,m.sender_user_id)
    )
$$;

-- One server-created operation and at most one actual answer per committed wake.
-- Never retain the prompt here or invent a second ID after a lost response.
CREATE TABLE managed_runtime.calls (
    message_id text NOT NULL,
    agent_id text NOT NULL,
    operation_id uuid NOT NULL DEFAULT gen_random_uuid() UNIQUE,
    reply_id text,
    PRIMARY KEY(message_id,agent_id),
    FOREIGN KEY(message_id,agent_id) REFERENCES chat.message_agent_wakes(message_id,agent_user_id) ON DELETE CASCADE
);
ALTER TABLE managed_runtime.calls ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON managed_runtime.calls FROM PUBLIC,anon,authenticated,service_role;

CREATE FUNCTION managed_runtime.admit_wake() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM managed_runtime.agents WHERE agent_id=NEW.agent_user_id) THEN RETURN NEW; END IF;
    IF NOT EXISTS (
        SELECT 1 FROM chat.messages m WHERE m.id=NEW.message_id AND m.deleted_at IS NULL
          AND m.retracted_at IS NULL AND m.edited_at IS NULL
          AND m.sender_user_id IS NOT NULL AND pg_input_is_valid(m.sender_user_id,'uuid')
          AND m.via_webhook IS NULL AND m.via_app IS NULL AND NOT m.sent_by_agent
          AND nullif(btrim(m.content),'') IS NOT NULL AND length(m.content)<=65536
          AND chat.message_visible_to(m.chat_id,m.created_at,m.is_whisper,m.sender_user_id,m.to_user_ids,NEW.agent_user_id)
          AND managed_runtime.can_invoke(m.chat_id,NEW.agent_user_id,m.sender_user_id)
    ) THEN RETURN NULL; END IF;
    RETURN NEW;
END $$;
CREATE TRIGGER managed_admit_wake BEFORE INSERT ON chat.message_agent_wakes
    FOR EACH ROW EXECUTE FUNCTION managed_runtime.admit_wake();

CREATE FUNCTION managed_runtime.queue_wake() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE
    request chat.messages;
    operation uuid;
BEGIN
    IF NOT EXISTS (SELECT 1 FROM managed_runtime.agents WHERE agent_id=NEW.agent_user_id) THEN RETURN NULL; END IF;
    SELECT * INTO STRICT request FROM chat.messages WHERE id=NEW.message_id;
    IF NOT managed_runtime.can_deliver(NEW.agent_user_id,request.chat_id,request.id,request.sender_user_id::uuid)
       OR NOT EXISTS (
           SELECT 1 FROM managed_runtime.agents a JOIN managed_runtime.hosts h USING(account_id)
            WHERE a.agent_id=NEW.agent_user_id AND identity.account_is_enabled(request.sender_user_id::uuid)
              AND managed_runtime.authorized(h.scope_id,a.agent_id,request.sender_user_id::uuid,request.chat_id)
       ) THEN
        RETURN NULL;
    END IF;
    INSERT INTO managed_runtime.calls(message_id,agent_id) VALUES(request.id,NEW.agent_user_id)
        ON CONFLICT DO NOTHING RETURNING operation_id INTO operation;
    IF FOUND THEN
        PERFORM managed_runtime.enqueue(NEW.agent_user_id,request.sender_user_id::uuid,operation,
            request.content,request.chat_id,request.id);
    END IF;
    RETURN NULL;
END $$;
CREATE TRIGGER managed_queue_wake AFTER INSERT ON chat.message_agent_wakes
    FOR EACH ROW EXECUTE FUNCTION managed_runtime.queue_wake();

-- The only destination is the original conversation. The original sender is
-- the only addressee; whispers and thread replies keep their boundaries.
CREATE FUNCTION managed_runtime.reply(p_agent text,p_chat text,p_message text,p_text text,p_operation uuid)
RETURNS void LANGUAGE plpgsql SET search_path='' AS $$
DECLARE
    request chat.messages;
    answer text;
BEGIN
    IF nullif(btrim(p_text),'') IS NULL THEN RAISE EXCEPTION 'managed_empty_reply'; END IF;
    PERFORM chat.lock_lines(ARRAY[p_chat]);
    SELECT * INTO request FROM chat.messages WHERE id=p_message AND chat_id=p_chat;
    IF NOT FOUND THEN RAISE EXCEPTION 'managed_reply_forbidden' USING ERRCODE='42501'; END IF;
    SELECT reply_id INTO answer FROM managed_runtime.calls
      WHERE message_id=p_message AND agent_id=p_agent AND operation_id=p_operation FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'managed_reply_forbidden' USING ERRCODE='42501'; END IF;
    IF answer IS NOT NULL THEN
        IF NOT EXISTS (SELECT 1 FROM chat.messages m WHERE m.id=answer AND m.chat_id=p_chat
            AND m.sender_user_id=p_agent AND m.content=p_text AND m.reply_to_message_id=p_message) THEN
            RAISE EXCEPTION 'managed_reply_conflict' USING ERRCODE='22023';
        END IF;
        RETURN;
    END IF;
    IF NOT EXISTS (SELECT 1 FROM managed_runtime.jobs j WHERE j.operation_id=p_operation
          AND j.agent_id=p_agent AND j.chat_id=p_chat AND j.message_id=p_message
          AND j.actor_id::text=request.sender_user_id AND j.state='running'
          AND j.expires_at>clock_timestamp() AND managed_runtime.valid(j))
       OR NOT managed_runtime.can_deliver(p_agent,p_chat,p_message,request.sender_user_id::uuid) THEN
        RAISE EXCEPTION 'managed_reply_forbidden' USING ERRCODE='42501';
    END IF;
    answer := gen_random_uuid()::text;
    INSERT INTO chat.messages(id,chat_id,sender_user_id,content,client_message_id,reply_to_message_id,
        thread_root_id,is_whisper,to_user_ids)
      VALUES(answer,p_chat,p_agent,p_text,answer,p_message,
        coalesce(request.thread_root_id,CASE WHEN request.is_thread_root THEN request.id END),
        request.is_whisper,ARRAY[request.sender_user_id]);
    UPDATE managed_runtime.calls SET reply_id=answer WHERE message_id=p_message AND agent_id=p_agent;
END $$;

REVOKE ALL ON FUNCTION managed_runtime.handover_group(text,text,text,boolean),
    managed_runtime.group_allows(uuid,text,text,text,text),managed_runtime.guard_group_seat(),
    managed_runtime.set_group_agent(text,text,text,boolean),managed_runtime.can_invoke(text,text,text),
    managed_runtime.can_deliver(text,text,text,uuid),managed_runtime.admit_wake(),
    managed_runtime.queue_wake(),managed_runtime.reply(text,text,text,text,uuid)
FROM PUBLIC,anon,authenticated,service_role;
