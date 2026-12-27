-- A removed agent takes no message, so nothing waits on it: removing its identity drops its rows of
-- chat.message_agent_waits, removing it from a conversation drops those of that conversation, and none is recorded for it
-- afterwards, nor for a message from before its seat. The rows already left behind go here.
--
-- A new function and three changed ones; creating or replacing a function locks no table.
-- Rollback in ops/rollback-removed-agent-waits.sql.
SET LOCAL lock_timeout = '5s';

-- @@@reports-first - a report records its wait while it holds its command's row, and takes no other lock that a removal
-- holds: account deletion and removing a computer reach the commands with the agent's identity and seats already taken.
-- So the removal waits: once it has the open commands, the delete sees what their reports wrote, and a report that comes
-- later waits for the removal to commit and reads the agent gone.
CREATE FUNCTION chat_private.drop_agent_waits(p_agent_user_id text, p_chat_id text)
RETURNS void LANGUAGE sql SET search_path = '' AS $function$
    SELECT 1 FROM identity.gugu_device_commands c
      JOIN identity.users u ON u.id = p_agent_user_id AND c.user_id = u.owner_user_id::uuid
     WHERE c.type = 'agent.deliver' AND jsonb_typeof(c.payload->'agent_user_id') = 'string'
       AND c.payload->>'agent_user_id' = p_agent_user_id AND c.status IN ('pending', 'running')
     ORDER BY c.id FOR SHARE OF c;
    DELETE FROM chat.message_agent_waits a USING chat.messages m
     WHERE a.agent_user_id = p_agent_user_id AND m.id = a.message_id AND (p_chat_id IS NULL OR m.chat_id = p_chat_id);
$function$;
REVOKE ALL ON FUNCTION chat_private.drop_agent_waits(text, text) FROM PUBLIC, anon, authenticated, service_role;

-- identity.archive_user gains one statement, edited in place.
DO $edit$
DECLARE def text := pg_get_functiondef('identity.archive_user(text,boolean)'::regprocedure);
    marker constant text := 'DELETE FROM identity.agent_scheduled_tasks t WHERE t.agent_user_id = target.id;';
BEGIN
    IF length(def) - length(replace(def, marker, '')) <> length(marker) THEN
        RAISE EXCEPTION 'Unexpected archive_user definition at %', marker;
    END IF;
    EXECUTE replace(def, marker, marker || $body$
    PERFORM chat_private.drop_agent_waits(target.id, NULL);$body$);
END $edit$;
-- Replacing a function closes it to clients (gg_revoke_public_execute_on_functions); the grant is given back.
GRANT EXECUTE ON FUNCTION identity.archive_user(text, boolean) TO authenticated;

-- A seat ends in several ways (removed, leaving, its owner leaving, a friendship ending); each deletes the row, and
-- chat.publish_member_change already runs for that.
DO $edit$
DECLARE def text := pg_get_functiondef('chat.publish_member_change()'::regprocedure);
    marker constant text := 'ELSIF TG_OP = ''UPDATE'' THEN';
BEGIN
    IF length(def) - length(replace(def, marker, '')) <> length(marker) THEN
        RAISE EXCEPTION 'Unexpected publish_member_change definition at %', marker;
    END IF;
    EXECUTE replace(def, marker, $body$    IF v_human IS NOT TRUE THEN
            PERFORM chat_private.drop_agent_waits(m.user_id, m.chat_id);
        END IF;
    $body$ || marker);
END $edit$;

-- A wait needs a seat that shows the message: an inbox starts after its seat (m.ingest_seq > joined_ingest_seq).
CREATE OR REPLACE FUNCTION chat_private.record_agent_wait(p_message_id text, p_agent_user_id text, p_owner_user_id text)
RETURNS void LANGUAGE sql SET search_path = '' AS $function$
    INSERT INTO chat.message_agent_waits (message_id, agent_user_id)
    SELECT m.id, w.agent_user_id
      FROM chat.messages m
      JOIN chat.message_agent_wakes w ON w.message_id = m.id AND w.agent_user_id = p_agent_user_id
      JOIN identity.users u ON u.id = w.agent_user_id AND u.owner_user_id = p_owner_user_id AND u.removed_at IS NULL
      JOIN chat.chat_members seat ON seat.chat_id = m.chat_id AND seat.user_id = w.agent_user_id
                                 AND m.ingest_seq > seat.joined_ingest_seq
     WHERE m.id = p_message_id AND m.deleted_at IS NULL AND m.retracted_at IS NULL AND NOT m.is_whisper
       AND NOT EXISTS (SELECT 1 FROM chat.message_deliveries d
                        WHERE d.message_id = m.id AND d.device_id = 'gugu-agent:' || w.agent_user_id AND d.status = 'read')
       AND NOT EXISTS (SELECT 1 FROM chat.chat_members cm
                        WHERE cm.chat_id = m.chat_id AND cm.user_id = w.agent_user_id AND cm.last_read_seq >= m.seq)
       AND NOT EXISTS (SELECT 1 FROM chat.message_agent_delivery_blocks b
                        WHERE b.message_id = m.id AND b.agent_user_id = w.agent_user_id)
    ON CONFLICT DO NOTHING
$function$;

-- A removal the functions from before are making right now is waited for: seats, then identities, as account deletion
-- takes them. The delete after them reads what it committed.
SELECT 1 FROM chat.chat_members s
 WHERE (s.chat_id, s.user_id) IN (SELECT m.chat_id, a.agent_user_id
                                    FROM chat.message_agent_waits a JOIN chat.messages m ON m.id = a.message_id)
 ORDER BY s.chat_id, s.user_id FOR KEY SHARE;
SELECT 1 FROM identity.users u
 WHERE u.id IN (SELECT agent_user_id FROM chat.message_agent_waits)
 ORDER BY u.id FOR SHARE;
DELETE FROM chat.message_agent_waits a USING identity.users u, chat.messages m
 WHERE u.id = a.agent_user_id AND m.id = a.message_id
   AND (u.removed_at IS NOT NULL
        OR NOT EXISTS (SELECT 1 FROM chat.chat_members seat
                        WHERE seat.chat_id = m.chat_id AND seat.user_id = a.agent_user_id AND m.ingest_seq > seat.joined_ingest_seq));
