-- A message an agent has not taken because no running Gugu instance holds it is recorded here, so the sender's client can
-- say so without reading it out of hidden chat rows.
--
-- Recorded from what hosts already write: an agent.deliver command that ends in `error` with result.reason 'undelivered'.
-- A whisper is not recorded, as hosts do not say it in the chat either.
-- Cleared when the agent is known to be held or to have the message:
--   * its read receipt of the message, or its read position passing it;
--   * a turn-failure notice it posts in the chat that is not 'undelivered' (a host that holds it wrote that);
--   * identity.clear_agent_waits, for a host that holds it and keeps the messages for later.
--
-- Cost where there is nothing to record or clear: an ordinary message, a person's read receipt and a settled command
-- other than an undelivered agent.deliver only evaluate a WHEN clause, and a person's read position nothing; an agent's
-- read position, read receipt and failure notice add one index probe.
--
-- Locks: the release itself takes nothing that writers or sign-ins wait for until the table is filled; an installer that
-- locks the policy tables when the transaction starts holds the sign-in tables for the whole release, backfill included.
-- The last block takes the release's own such locks: none is waited for longer than 10 ms, a refusal lets all of them go
-- and tries again, and after one second the release fails with 55P03 and changes nothing: run the installer again.
-- Rollback in ops/rollback-agent-waits.sql.
SET LOCAL lock_timeout = '5s';

-- Its foreign keys come at the end: each locks the table it points at against writes.
CREATE TABLE chat.message_agent_waits (
    message_id text NOT NULL,
    agent_user_id text NOT NULL,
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

CREATE FUNCTION chat_private.clear_agent_wait_on_receipt()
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

REVOKE ALL ON FUNCTION chat_private.record_wait_of_undelivered_command(), chat_private.clear_agent_wait_on_receipt(),
    chat_private.clear_agent_waits_on_notice() FROM PUBLIC, anon, authenticated, service_role;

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

-- Two functions gain their part here, edited in place: replacing a function locks no table.
--   chat.message_row: the row a client receives for a changed message names the agents it waits on.
--   chat.publish_member_change: it already sees every advance of a read position, and whether a person's.
CREATE TABLE chat_private.agent_waits_predecessor (definition text NOT NULL);
REVOKE ALL ON chat_private.agent_waits_predecessor FROM PUBLIC, anon, authenticated, service_role;
INSERT INTO chat_private.agent_waits_predecessor
SELECT pg_get_functiondef(p.oid) FROM pg_proc p
 WHERE p.oid IN ('chat.message_row(text)'::regprocedure, 'chat.publish_member_change()'::regprocedure);

DO $edit$
DECLARE def text;
    row_marker constant text := '''delivery_blocks'', COALESCE(';
    read_marker constant text := 'IF v_human THEN PERFORM chat.note_self(m.chat_id, m.user_id, ''read''); END IF;';
BEGIN
    SELECT definition INTO STRICT def FROM chat_private.agent_waits_predecessor
     WHERE definition LIKE '%FUNCTION chat.message_row(%';
    IF length(def) - length(replace(def, row_marker, '')) <> length(row_marker) THEN
        RAISE EXCEPTION 'Unexpected message_row definition at %', row_marker;
    END IF;
    EXECUTE replace(def, row_marker, $body$'waiting_agents', COALESCE((SELECT jsonb_agg(a.agent_user_id ORDER BY a.agent_user_id)
            FROM chat.message_agent_waits a WHERE a.message_id = m.id), '[]'::jsonb),
        $body$ || row_marker);

    SELECT definition INTO STRICT def FROM chat_private.agent_waits_predecessor
     WHERE definition LIKE '%FUNCTION chat.publish_member_change(%';
    IF length(def) - length(replace(def, read_marker, '')) <> length(read_marker) THEN
        RAISE EXCEPTION 'Unexpected publish_member_change definition at %', read_marker;
    END IF;
    -- An agent has what its read position passed, with or without a receipt of each message.
    EXECUTE replace(def, read_marker, $body$IF v_human THEN PERFORM chat.note_self(m.chat_id, m.user_id, 'read');
            ELSE
                DELETE FROM chat.message_agent_waits a USING chat.messages x
                 WHERE a.agent_user_id = m.user_id AND x.id = a.message_id
                   AND x.chat_id = m.chat_id AND x.seq <= m.last_read_seq;
            END IF;$body$);
END $edit$;

-- @@@all-or-nothing-locks - message writes and sign-ins take these tables in other orders, so never queue for them. The
-- policy statement comes last: on Supabase it locks every table of Auth, Storage and Realtime until the commit.
DO $locks$
DECLARE give_up timestamptz := pg_catalog.clock_timestamp() + interval '1 second';
BEGIN
    LOOP
        BEGIN
            SET LOCAL lock_timeout = '10ms';
            ALTER TABLE chat.message_agent_waits
                ADD FOREIGN KEY (message_id) REFERENCES chat.messages(id) ON DELETE CASCADE,
                ADD FOREIGN KEY (agent_user_id) REFERENCES identity.users(id) ON DELETE CASCADE;

            CREATE TRIGGER agent_deliver_records_wait AFTER UPDATE OF status ON identity.gugu_device_commands
                FOR EACH ROW WHEN (NEW.type = 'agent.deliver' AND NEW.status = 'error' AND NEW.result->>'reason' = 'undelivered')
                EXECUTE FUNCTION chat_private.record_wait_of_undelivered_command();
            CREATE TRIGGER message_deliveries_clear_agent_wait AFTER INSERT OR UPDATE ON chat.message_deliveries
                FOR EACH ROW WHEN (NEW.status = 'read' AND starts_with(NEW.device_id, 'gugu-agent:'))
                EXECUTE FUNCTION chat_private.clear_agent_wait_on_receipt();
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

            CREATE POLICY message_agent_waits_visible ON chat.message_agent_waits FOR SELECT TO authenticated
                USING (EXISTS (SELECT 1 FROM chat.messages m WHERE m.id = message_agent_waits.message_id));
            EXIT;
        EXCEPTION WHEN lock_not_available THEN
            IF pg_catalog.clock_timestamp() >= give_up THEN RAISE; END IF;
        END;
        PERFORM pg_catalog.pg_sleep(0.03);
    END LOOP;
END $locks$;
-- The short wait was for that block only; SET LOCAL lasts as long as the transaction.
SET LOCAL lock_timeout = '5s';
