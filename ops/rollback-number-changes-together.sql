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

-- Altered first: it waits for the transactions that have marks, and new ones wait until the old functions are back.
ALTER TABLE chat.message_marks DROP CONSTRAINT message_marks_pkey, DROP COLUMN xact;
COMMENT ON TABLE chat.message_marks IS 'Messages a transaction changed without touching their rows (a file state change), numbered and removed at its commit. Never holds a committed row.';
DROP FUNCTION chat.number_messages(text[]);
DROP FUNCTION chat.take_ev(text, bigint);

CREATE OR REPLACE FUNCTION chat.touch_message_on_commit() RETURNS trigger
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

DELETE FROM gugu_install.releases WHERE version = '20261225083000_number_changes_together';
NOTIFY pgrst, 'reload schema';
COMMIT;
