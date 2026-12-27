-- A removed agent takes no message, so nothing waits on it: removing its identity drops its rows of
-- chat.message_agent_waits, removing it from a conversation drops those of that conversation, and none is recorded for it
-- afterwards. The rows already left behind go here.
--
-- Three functions change; replacing a function locks no table.
-- Rollback in ops/rollback-removed-agent-waits.sql.
SET LOCAL lock_timeout = '5s';

-- identity.archive_user gains one statement, edited in place.
DO $edit$
DECLARE def text := pg_get_functiondef('identity.archive_user(text,boolean)'::regprocedure);
    marker constant text := 'DELETE FROM identity.agent_scheduled_tasks t WHERE t.agent_user_id = target.id;';
BEGIN
    IF length(def) - length(replace(def, marker, '')) <> length(marker) THEN
        RAISE EXCEPTION 'Unexpected archive_user definition at %', marker;
    END IF;
    EXECUTE replace(def, marker, marker || $body$
    DELETE FROM chat.message_agent_waits a WHERE a.agent_user_id = target.id;$body$);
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
    EXECUTE replace(def, marker, $body$    DELETE FROM chat.message_agent_waits a USING chat.messages x
             WHERE a.agent_user_id = m.user_id AND x.id = a.message_id AND x.chat_id = m.chat_id;
    $body$ || marker);
END $edit$;

-- @@@share-the-rows - a removal holds the agent's row, or deletes its seat, until it commits. Locking both here waits for
-- one that is running and reads what it leaves; one that starts later waits for this wait to commit, then drops it.
CREATE OR REPLACE FUNCTION chat_private.record_agent_wait(p_message_id text, p_agent_user_id text, p_owner_user_id text)
RETURNS void LANGUAGE sql SET search_path = '' AS $function$
    INSERT INTO chat.message_agent_waits (message_id, agent_user_id)
    SELECT m.id, w.agent_user_id
      FROM chat.messages m
      JOIN chat.message_agent_wakes w ON w.message_id = m.id AND w.agent_user_id = p_agent_user_id
      JOIN identity.users u ON u.id = w.agent_user_id AND u.owner_user_id = p_owner_user_id AND u.removed_at IS NULL
      JOIN chat.chat_members seat ON seat.chat_id = m.chat_id AND seat.user_id = w.agent_user_id
     WHERE m.id = p_message_id AND m.deleted_at IS NULL AND m.retracted_at IS NULL AND NOT m.is_whisper
       AND NOT EXISTS (SELECT 1 FROM chat.message_deliveries d
                        WHERE d.message_id = m.id AND d.device_id = 'gugu-agent:' || w.agent_user_id AND d.status = 'read')
       AND NOT EXISTS (SELECT 1 FROM chat.chat_members cm
                        WHERE cm.chat_id = m.chat_id AND cm.user_id = w.agent_user_id AND cm.last_read_seq >= m.seq)
       AND NOT EXISTS (SELECT 1 FROM chat.message_agent_delivery_blocks b
                        WHERE b.message_id = m.id AND b.agent_user_id = w.agent_user_id)
       FOR SHARE OF u FOR KEY SHARE OF seat
    ON CONFLICT DO NOTHING
$function$;

DELETE FROM chat.message_agent_waits a USING identity.users u, chat.messages m
 WHERE u.id = a.agent_user_id AND m.id = a.message_id
   AND (u.removed_at IS NOT NULL OR NOT EXISTS (SELECT 1 FROM chat.chat_members seat
                                                 WHERE seat.chat_id = m.chat_id AND seat.user_id = a.agent_user_id));
