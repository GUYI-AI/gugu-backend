-- Back to one number and one broadcast for each changed message. Stops the release only when nothing later is installed.
BEGIN;
SET LOCAL lock_timeout = '5s';
SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('gugu:foundation-install:v1', 0));
DO $order$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM gugu_install.releases WHERE version = '20261225083000_number_changes_together')
       OR EXISTS (SELECT 1 FROM gugu_install.releases WHERE version <> 'foundation-v1' AND version > '20261225083000_number_changes_together') THEN
        RAISE EXCEPTION '20261225083000_number_changes_together rollback requires its release and no later release';
    END IF;
END $order$;
LOCK TABLE chat.messages, chat.message_reactions, chat.message_deliveries, chat.message_agent_delivery_blocks,
  chat.message_events, chat.message_marks IN ACCESS EXCLUSIVE MODE;

DROP TRIGGER message_marks_number ON chat.message_marks;
ALTER TABLE chat.message_marks DROP CONSTRAINT message_marks_pkey, DROP COLUMN xact;
COMMENT ON TABLE chat.message_marks IS 'Messages a transaction changed without touching their rows (a file state change), numbered and removed at its commit. Never holds a committed row.';
ALTER TABLE chat.message_events ADD COLUMN pass bigint;
COMMENT ON TABLE chat.message_events IS 'ev of each message''s latest change; NULL until the writing transaction commits. A message without a row predates event numbers; its ev is its seq. pass: the numbering pass that took ev (see touch_message).';
CREATE SEQUENCE chat.ev_passes START WITH 1 INCREMENT BY 1 NO MINVALUE NO MAXVALUE CACHE 1;
REVOKE ALL ON SEQUENCE chat.ev_passes FROM service_role;

DROP FUNCTION chat.number_messages(text[]);
DROP FUNCTION chat.take_ev(text, bigint);

CREATE FUNCTION chat.take_ev(p_chat_id text) RETURNS bigint
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO ''
    AS $$
    INSERT INTO chat.chat_event_heads AS h (chat_id, next_ev)
    SELECT c.id, c.next_message_seq + 1 FROM chat.chats c WHERE c.id = p_chat_id
    ON CONFLICT (chat_id) DO UPDATE SET next_ev = h.next_ev + 1
    RETURNING h.next_ev - 1;
$$;

CREATE FUNCTION chat.touch_message(p_message_id text) RETURNS bigint
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $$
DECLARE v_chat text; v_ev bigint; v_fresh boolean; v_pass bigint := NULLIF(current_setting('gugu.ev_pass', true), '')::bigint;
BEGIN
    SELECT m.chat_id INTO v_chat FROM chat.messages m WHERE m.id = p_message_id;
    IF v_chat IS NULL THEN RETURN NULL; END IF;
    IF v_pass IS NULL THEN
        v_pass := nextval('chat.ev_passes');
        PERFORM set_config('gugu.ev_pass', v_pass::text, true);
    ELSE
        SELECT e.ev INTO v_ev FROM chat.message_events e WHERE e.message_id = p_message_id AND e.pass = v_pass;
        IF v_ev IS NOT NULL THEN RETURN v_ev; END IF;
    END IF;
    PERFORM chat.note_ev_chat(v_chat);
    PERFORM chat.lock_noted_ev_chats();
    v_ev := chat.take_ev(v_chat);
    SELECT e.fresh INTO v_fresh FROM chat.message_events e WHERE e.message_id = p_message_id;
    INSERT INTO chat.message_events AS e (message_id, chat_id, ev, pass) VALUES (p_message_id, v_chat, v_ev, v_pass)
    ON CONFLICT (message_id) DO UPDATE SET ev = excluded.ev, pass = excluded.pass, fresh = false;
    PERFORM chat.publish_message_change(p_message_id, v_ev, COALESCE(v_fresh, false));
    RETURN v_ev;
END $$;

CREATE FUNCTION chat.touch_message_on_commit() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $$
BEGIN
    IF TG_TABLE_NAME = 'messages' THEN
        PERFORM chat.touch_message(NEW.id);
    ELSIF TG_TABLE_NAME = 'message_events' THEN
        PERFORM chat.touch_message(NEW.message_id);
    ELSIF TG_OP = 'DELETE' THEN
        PERFORM chat.touch_message(OLD.message_id);
    ELSE
        PERFORM chat.touch_message(NEW.message_id);
    END IF;
    RETURN NULL;
END $$;

CREATE OR REPLACE FUNCTION chat.mark_message_changed(p_message_id text, p_chat_id text) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $$
BEGIN
    PERFORM set_config('gugu.ev_pass', '', true);  -- a change after a numbering pass starts the next one
    PERFORM chat.note_ev_chat(p_chat_id);
    -- @@@heads-before-events - no message_events write before commit; see 20261217100500.
    INSERT INTO chat.message_marks (message_id) VALUES (p_message_id);
END $$;

CREATE OR REPLACE FUNCTION chat.note_message_change() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $$
DECLARE v_message text; v_chat text; v_source text;
BEGIN
    PERFORM set_config('gugu.ev_pass', '', true);  -- a change after a numbering pass starts the next one
    IF TG_TABLE_NAME = 'messages' THEN
        IF TG_OP = 'INSERT' THEN
            -- mark_message_changed, with fresh set in the same write: a second write would queue a second numbering.
            PERFORM chat.note_ev_chat(NEW.chat_id);
            INSERT INTO chat.message_events (message_id, chat_id, ev, fresh) VALUES (NEW.id, NEW.chat_id, NULL, true)
            ON CONFLICT (message_id) DO NOTHING;
            -- A topic's new message also takes its source group's head_seq at commit.
            SELECT c.source_chat_id INTO v_source FROM chat.chats c WHERE c.id = NEW.chat_id AND c.kind = 'topic';
            PERFORM chat.note_ev_chat(v_source);
        ELSE
            PERFORM chat.note_ev_chat(NEW.chat_id);
        END IF;
        RETURN NULL;
    END IF;
    v_message := CASE WHEN TG_OP = 'DELETE' THEN OLD.message_id ELSE NEW.message_id END;
    SELECT m.chat_id INTO v_chat FROM chat.messages m WHERE m.id = v_message;
    PERFORM chat.note_ev_chat(v_chat);
    RETURN NULL;
END $$;

CREATE OR REPLACE FUNCTION chat.number_marked_message() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $$
BEGIN
    DELETE FROM chat.message_marks WHERE message_id = NEW.message_id;
    PERFORM chat.touch_message(NEW.message_id);
    RETURN NULL;
END $$;

REVOKE ALL ON FUNCTION chat.take_ev(text), chat.touch_message(text), chat.touch_message_on_commit() FROM PUBLIC;

CREATE CONSTRAINT TRIGGER messages_ev_changed AFTER UPDATE ON chat.messages DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN ((((((((((((((((((((((((((old.content IS DISTINCT FROM new.content) OR (old.content_type IS DISTINCT FROM new.content_type)) OR (old.encrypted_content IS DISTINCT FROM new.encrypted_content)) OR (old.encryption_key_id IS DISTINCT FROM new.encryption_key_id)) OR (old.deleted_at IS DISTINCT FROM new.deleted_at)) OR (old.edited_at IS DISTINCT FROM new.edited_at)) OR (old.retracted_at IS DISTINCT FROM new.retracted_at)) OR (old.to_user_ids IS DISTINCT FROM new.to_user_ids)) OR (old.is_whisper IS DISTINCT FROM new.is_whisper)) OR (old.is_thread_root IS DISTINCT FROM new.is_thread_root)) OR (old.thread_root_id IS DISTINCT FROM new.thread_root_id)) OR (old.reply_to_message_id IS DISTINCT FROM new.reply_to_message_id)) OR (old.storage_bucket_id IS DISTINCT FROM new.storage_bucket_id)) OR (old.storage_object_name IS DISTINCT FROM new.storage_object_name)) OR (old.file_item_id IS DISTINCT FROM new.file_item_id)) OR (old.file_version IS DISTINCT FROM new.file_version)) OR (old.file_blob_id IS DISTINCT FROM new.file_blob_id)) OR (old.annotations IS DISTINCT FROM new.annotations)) OR (old.sender_user_id IS DISTINCT FROM new.sender_user_id)) OR (old.client_message_id IS DISTINCT FROM new.client_message_id)) OR (old.created_at IS DISTINCT FROM new.created_at)) OR (old.send_group_id IS DISTINCT FROM new.send_group_id)) OR (old.send_group_size IS DISTINCT FROM new.send_group_size)) OR (old.via_app IS DISTINCT FROM new.via_app)) OR (old.via_webhook IS DISTINCT FROM new.via_webhook))) EXECUTE FUNCTION chat.touch_message_on_commit();
CREATE CONSTRAINT TRIGGER message_reactions_ev_added AFTER INSERT ON chat.message_reactions DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION chat.touch_message_on_commit();
CREATE CONSTRAINT TRIGGER message_reactions_ev_removed AFTER DELETE ON chat.message_reactions DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION chat.touch_message_on_commit();
CREATE CONSTRAINT TRIGGER message_deliveries_ev_added AFTER INSERT ON chat.message_deliveries DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION chat.touch_message_on_commit();
CREATE CONSTRAINT TRIGGER message_deliveries_ev_changed AFTER UPDATE ON chat.message_deliveries DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN (((old.status IS DISTINCT FROM new.status) OR (old.device_id IS DISTINCT FROM new.device_id))) EXECUTE FUNCTION chat.touch_message_on_commit();
CREATE CONSTRAINT TRIGGER message_deliveries_ev_removed AFTER DELETE ON chat.message_deliveries DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION chat.touch_message_on_commit();
CREATE CONSTRAINT TRIGGER message_agent_delivery_blocks_ev_added AFTER INSERT ON chat.message_agent_delivery_blocks DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION chat.touch_message_on_commit();
CREATE CONSTRAINT TRIGGER message_agent_delivery_blocks_ev_changed AFTER UPDATE ON chat.message_agent_delivery_blocks DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN (((old.agent_user_id IS DISTINCT FROM new.agent_user_id) OR (old.reason IS DISTINCT FROM new.reason))) EXECUTE FUNCTION chat.touch_message_on_commit();
CREATE CONSTRAINT TRIGGER message_agent_delivery_blocks_ev_removed AFTER DELETE ON chat.message_agent_delivery_blocks DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION chat.touch_message_on_commit();
CREATE CONSTRAINT TRIGGER message_events_ev_pending AFTER INSERT OR UPDATE ON chat.message_events DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN ((new.ev IS NULL)) EXECUTE FUNCTION chat.touch_message_on_commit();
CREATE CONSTRAINT TRIGGER message_marks_number AFTER INSERT ON chat.message_marks DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION chat.number_marked_message();

DELETE FROM gugu_install.releases WHERE version = '20261225083000_number_changes_together';
NOTIFY pgrst, 'reload schema';
COMMIT;
