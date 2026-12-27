-- A message an agent has not taken because no running Gugu instance holds it is recorded here, so the sender's client can
-- say so without reading it out of hidden chat rows.
--
-- Recorded from what hosts already write: an agent.deliver command that ends in `error` with result.reason 'undelivered'.
-- A whisper is not recorded, as hosts do not say it in the chat either.
-- Cleared when the agent is known to be held or to have the message:
--   * its read receipt of the message;
--   * a turn-failure notice it posts in the chat that is not 'undelivered' (a host that holds it wrote that);
--   * identity.clear_agent_waits, for a host that holds it and keeps the messages for later.
--
-- Cost where there is nothing to record or clear: a person's read receipt and an ordinary message only evaluate a WHEN
-- clause; an agent's read receipt and an agent's failure notice add one index probe; a settled command other than an
-- undelivered agent.deliver only evaluates a WHEN clause.
-- Rollback in ops/rollback-agent-waits.sql.
SET LOCAL lock_timeout = '5s';

CREATE TABLE chat.message_agent_waits (
    message_id text NOT NULL REFERENCES chat.messages(id) ON DELETE CASCADE,
    agent_user_id text NOT NULL REFERENCES identity.users(id) ON DELETE CASCADE,
    PRIMARY KEY (message_id, agent_user_id)
);
CREATE INDEX message_agent_waits_agent ON chat.message_agent_waits (agent_user_id, message_id);
ALTER TABLE chat.message_agent_waits ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE chat.message_agent_waits FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON TABLE chat.message_agent_waits TO authenticated;
GRANT SELECT, INSERT, DELETE, UPDATE ON TABLE chat.message_agent_waits TO service_role;

CREATE FUNCTION chat_private.record_agent_wait(p_message_id text, p_agent_user_id text, p_owner_user_id text)
RETURNS void LANGUAGE sql SET search_path = '' AS $function$
    INSERT INTO chat.message_agent_waits (message_id, agent_user_id)
    SELECT m.id, w.agent_user_id
      FROM chat.messages m
      JOIN chat.message_agent_wakes w ON w.message_id = m.id AND w.agent_user_id = p_agent_user_id
      JOIN identity.users u ON u.id = w.agent_user_id AND u.owner_user_id = p_owner_user_id
     WHERE m.id = p_message_id AND m.deleted_at IS NULL AND m.retracted_at IS NULL AND NOT m.is_whisper
       AND NOT EXISTS (SELECT 1 FROM chat.message_deliveries d
                        WHERE d.message_id = m.id AND d.device_id = 'gugu-agent:' || w.agent_user_id AND d.status = 'read')
       AND NOT EXISTS (SELECT 1 FROM chat.chat_members cm
                        WHERE cm.chat_id = m.chat_id AND cm.user_id = w.agent_user_id AND cm.last_read_seq >= m.seq)
       AND NOT EXISTS (SELECT 1 FROM chat.message_agent_delivery_blocks b
                        WHERE b.message_id = m.id AND b.agent_user_id = w.agent_user_id)
    ON CONFLICT DO NOTHING
$function$;
REVOKE ALL ON FUNCTION chat_private.record_agent_wait(text, text, text) FROM PUBLIC, anon, authenticated, service_role;

-- The messages waiting now. Before the triggers below, so that nothing is published for them: a client reads the table
-- with the messages it loads. A notice the agent posted after the command says a host has held it since.
SELECT chat_private.record_agent_wait(c.payload->>'message_id', c.payload->>'agent_user_id', c.user_id::text)
  FROM identity.gugu_device_commands c
 WHERE c.type = 'agent.deliver' AND c.status = 'error' AND c.result->>'reason' = 'undelivered'
   AND NOT EXISTS (SELECT 1 FROM chat.messages n
                    WHERE n.chat_id = c.payload->>'chat_id' AND n.sender_user_id = c.payload->>'agent_user_id'
                      AND n.content_type = 'system' AND n.created_at > c.completed_at
                      AND n.client_message_id LIKE 'turn-failure:%' AND n.client_message_id NOT LIKE '%:undelivered');

CREATE FUNCTION chat_private.record_wait_of_undelivered_command()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $function$
BEGIN
    PERFORM chat_private.record_agent_wait(NEW.payload->>'message_id', NEW.payload->>'agent_user_id', NEW.user_id::text);
    RETURN NULL;
END $function$;

CREATE FUNCTION chat_private.clear_agent_wait_on_read()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $function$
BEGIN
    DELETE FROM chat.message_agent_waits
     WHERE message_id = NEW.message_id AND agent_user_id = substr(NEW.device_id, length('gugu-agent:') + 1);
    RETURN NULL;
END $function$;

CREATE FUNCTION chat_private.clear_agent_waits_on_notice()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $function$
BEGIN
    DELETE FROM chat.message_agent_waits w USING chat.messages m
     WHERE w.agent_user_id = NEW.sender_user_id AND m.id = w.message_id AND m.chat_id = NEW.chat_id;
    RETURN NULL;
END $function$;

REVOKE ALL ON FUNCTION chat_private.record_wait_of_undelivered_command(), chat_private.clear_agent_wait_on_read(),
    chat_private.clear_agent_waits_on_notice() FROM PUBLIC, anon, authenticated, service_role;

CREATE TRIGGER agent_deliver_records_wait AFTER UPDATE OF status ON identity.gugu_device_commands
    FOR EACH ROW WHEN (NEW.type = 'agent.deliver' AND NEW.status = 'error' AND NEW.result->>'reason' = 'undelivered')
    EXECUTE FUNCTION chat_private.record_wait_of_undelivered_command();
CREATE TRIGGER message_deliveries_clear_agent_wait AFTER INSERT OR UPDATE ON chat.message_deliveries
    FOR EACH ROW WHEN (NEW.status = 'read' AND starts_with(NEW.device_id, 'gugu-agent:'))
    EXECUTE FUNCTION chat_private.clear_agent_wait_on_read();
CREATE TRIGGER messages_clear_agent_waits AFTER INSERT ON chat.messages
    FOR EACH ROW WHEN (NEW.content_type = 'system' AND NEW.client_message_id LIKE 'turn-failure:%'
                       AND NEW.client_message_id NOT LIKE '%:undelivered')
    EXECUTE FUNCTION chat_private.clear_agent_waits_on_notice();

-- A wait that appears or goes is a change of its message, as a delivery block is.
CREATE CONSTRAINT TRIGGER message_agent_waits_ev_added AFTER INSERT ON chat.message_agent_waits
    DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION chat.touch_message_on_commit();
CREATE TRIGGER message_agent_waits_ev_added_noted AFTER INSERT ON chat.message_agent_waits
    FOR EACH ROW EXECUTE FUNCTION chat.note_message_change();
CREATE CONSTRAINT TRIGGER message_agent_waits_ev_removed AFTER DELETE ON chat.message_agent_waits
    DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION chat.touch_message_on_commit();
CREATE TRIGGER message_agent_waits_ev_removed_noted AFTER DELETE ON chat.message_agent_waits
    FOR EACH ROW EXECUTE FUNCTION chat.note_message_change();

CREATE FUNCTION identity.clear_agent_waits(p_agent_user_id text, p_chat_id text)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $function$
BEGIN
    IF NOT identity.can_write_agent_runtime_state(p_agent_user_id) THEN
        RAISE EXCEPTION 'agent runtime state for % is not writable by current user', p_agent_user_id;
    END IF;
    DELETE FROM chat.message_agent_waits w USING chat.messages m
     WHERE w.agent_user_id = p_agent_user_id AND m.id = w.message_id AND m.chat_id = p_chat_id;
END $function$;
REVOKE ALL ON FUNCTION identity.clear_agent_waits(text, text) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION identity.clear_agent_waits(text, text) TO authenticated;

-- The row a client receives for a changed message names the agents it waits on.
CREATE TABLE chat_private.agent_waits_predecessor (definition text NOT NULL);
REVOKE ALL ON chat_private.agent_waits_predecessor FROM PUBLIC, anon, authenticated, service_role;
INSERT INTO chat_private.agent_waits_predecessor
SELECT pg_get_functiondef('chat.message_row(text)'::regprocedure);

DO $row$
DECLARE def text; marker constant text := '''delivery_blocks'', COALESCE(';
BEGIN
    SELECT definition INTO STRICT def FROM chat_private.agent_waits_predecessor;
    IF length(def) - length(replace(def, marker, '')) <> length(marker) THEN
        RAISE EXCEPTION 'Unexpected message_row definition at %', marker;
    END IF;
    EXECUTE replace(def, marker, $body$'waiting_agents', COALESCE((SELECT jsonb_agg(a.agent_user_id ORDER BY a.agent_user_id)
            FROM chat.message_agent_waits a WHERE a.message_id = m.id), '[]'::jsonb),
        $body$ || marker);
END $row$;

-- Last: on Supabase a policy statement locks the sign-in tables until the transaction ends.
CREATE POLICY message_agent_waits_visible ON chat.message_agent_waits FOR SELECT TO authenticated
    USING (EXISTS (SELECT 1 FROM chat.messages m WHERE m.id = message_agent_waits.message_id));
