-- A transaction numbers the messages it changed together, once, at commit.
--
-- Each changed message was numbered on its own: its own update of the conversation's chat.chat_event_heads row and its own
-- broadcast. Erasing an account whose agent sent 50,000 messages updated that row 50,000 times in one transaction (each
-- update walks the versions the transaction left before it) and broadcast 50,000 rows: 20 s, past the statement timeout.
--
-- Now a change is written to chat.message_marks as it happens, the only thing done at statement time (the conversation's line
-- is still taken before any chat.message_events write, 20261217100500), and one deferred call at commit numbers
-- everything the transaction marked: one block of numbers a conversation. New messages are broadcast one by one as before;
-- of the messages that changed, a conversation hears only the highest number, and a client that sees the numbers jump reads
-- the rest with events_since.
--
-- Installed while people send: no trigger is added or dropped and no table they write is altered, only functions change.
-- chat.message_marks is altered; before this release only file changes write it. The per-change triggers stay and call
-- touch_message_on_commit (below). touch_message, take_ev(text), chat.ev_passes and message_events.pass stay unused until a
-- release that has to lock those tables anyway drops them with the triggers.
--
-- Rollback: ops/rollback-number-changes-together.sql.
SET LOCAL lock_timeout = '5s';

-- Keyed by the transaction too: two transactions changing one message never wait for each other's mark.
-- Empty between transactions: every mark is deleted by the commit that made it.
ALTER TABLE chat.message_marks
  ADD COLUMN xact xid8 NOT NULL DEFAULT pg_current_xact_id(),
  ADD CONSTRAINT message_marks_pkey PRIMARY KEY (xact, message_id);
COMMENT ON TABLE chat.message_marks IS 'Messages a transaction changed, numbered together and removed as it commits.';

-- The next p_count numbers of a conversation; the answer is the first of them.
CREATE FUNCTION chat.take_ev(p_chat_id text, p_count bigint) RETURNS bigint
LANGUAGE sql SECURITY DEFINER SET search_path TO '' AS $$
    INSERT INTO chat.chat_event_heads AS h (chat_id, next_ev)
    SELECT c.id, c.next_message_seq + p_count FROM chat.chats c WHERE c.id = p_chat_id
    ON CONFLICT (chat_id) DO UPDATE SET next_ev = h.next_ev + p_count
    RETURNING h.next_ev - p_count;
$$;

-- Joined from unnest and planned once: planning it again for each call cost a single send or edit about a quarter more
-- than the per-message path this replaces, and = ANY of a parameter would be searched row by row in a generic plan.
CREATE FUNCTION chat.number_messages(p_message_ids text[]) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO '' SET plan_cache_mode = force_generic_plan AS $$
DECLARE v_chat record; v_first bigint; v_told record;
BEGIN
    -- Every conversation was noted when its message was marked: all are locked here, in one order.
    PERFORM chat.lock_noted_ev_chats();
    FOR v_chat IN SELECT m.chat_id, count(*) AS n, array_agg(m.id) AS ids
                    FROM unnest(p_message_ids) u(id) JOIN chat.messages m ON m.id = u.id
                   GROUP BY m.chat_id ORDER BY m.chat_id LOOP
        v_first := chat.take_ev(v_chat.chat_id, v_chat.n);
        FOR v_told IN
            WITH numbered AS (
                SELECT m.id, v_first - 1 + pg_catalog.row_number() OVER (ORDER BY m.seq) AS ev, COALESCE(e.fresh, false) AS fresh
                  FROM unnest(v_chat.ids) u(id) JOIN chat.messages m ON m.id = u.id
                  LEFT JOIN chat.message_events e ON e.message_id = m.id
            ), written AS (
                INSERT INTO chat.message_events AS e (message_id, chat_id, ev, fresh)
                SELECT n.id, v_chat.chat_id, n.ev, false FROM numbered n
                ON CONFLICT (message_id) DO UPDATE SET ev = excluded.ev, fresh = false
            )
            SELECT n.id, n.ev, n.fresh FROM numbered n
             WHERE n.fresh OR n.ev = (SELECT max(c.ev) FROM numbered c WHERE NOT c.fresh)
             ORDER BY n.ev
        LOOP
            PERFORM chat.publish_message_change(v_told.id, v_told.ev, v_told.fresh);
        END LOOP;
    END LOOP;
END $$;

-- One commit is asked for the numbers once: every mark also writes the row '', the same row for the whole transaction, and
-- only the call for that row does anything. A call for each mark would walk every mark the transaction had already deleted
-- (50,000 of them: 100 s). Under SET CONSTRAINTS IMMEDIATE each statement's marks are numbered at its end.
CREATE OR REPLACE FUNCTION chat.number_marked_message() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO '' AS $$
DECLARE v_marked text[];
BEGIN
    IF NEW.message_id <> '' THEN RETURN NULL; END IF;
    WITH taken AS (
        DELETE FROM chat.message_marks k WHERE k.xact = pg_current_xact_id() RETURNING k.message_id
    )
    SELECT array_agg(t.message_id) INTO v_marked FROM taken t WHERE t.message_id <> '';
    IF v_marked IS NOT NULL THEN
        PERFORM chat.number_messages(v_marked);
    END IF;
    RETURN NULL;
END $$;

CREATE OR REPLACE FUNCTION chat.mark_message_changed(p_message_id text, p_chat_id text) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO '' AS $$
BEGIN
    PERFORM chat.note_ev_chat(p_chat_id);
    -- @@@heads-before-events - no message_events write before commit; see 20261217100500.
    INSERT INTO chat.message_marks (message_id) VALUES (p_message_id), ('') ON CONFLICT DO NOTHING;
END $$;

CREATE OR REPLACE FUNCTION chat.note_message_change() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO '' AS $$
DECLARE v_message text; v_chat text; v_source text;
BEGIN
    IF TG_TABLE_NAME = 'messages' THEN
        IF TG_OP = 'INSERT' THEN
            PERFORM chat.note_ev_chat(NEW.chat_id);
            INSERT INTO chat.message_events (message_id, chat_id, ev, fresh) VALUES (NEW.id, NEW.chat_id, NULL, true)
            ON CONFLICT (message_id) DO NOTHING;
            -- A topic's new message also takes its source group's head_seq at commit.
            SELECT c.source_chat_id INTO v_source FROM chat.chats c WHERE c.id = NEW.chat_id AND c.kind = 'topic';
            PERFORM chat.note_ev_chat(v_source);
            INSERT INTO chat.message_marks (message_id) VALUES (NEW.id), ('') ON CONFLICT DO NOTHING;
        ELSE
            PERFORM chat.mark_message_changed(NEW.id, NEW.chat_id);
        END IF;
        RETURN NULL;
    END IF;
    v_message := CASE WHEN TG_OP = 'DELETE' THEN OLD.message_id ELSE NEW.message_id END;
    SELECT m.chat_id INTO v_chat FROM chat.messages m WHERE m.id = v_message;
    -- A row that went with its message (cascade) leaves nothing to number.
    IF v_chat IS NOT NULL THEN
        PERFORM chat.mark_message_changed(v_message, v_chat);
    END IF;
    RETURN NULL;
END $$;

-- The triggers that numbered one change each still call this at commit. A change made since this release is already marked,
-- or already numbered by this transaction, and nothing is left to do. A transaction that was open while this was installed
-- marked nothing in its earlier statements: what it changed is marked here, so no message is left without a number.
CREATE OR REPLACE FUNCTION chat.touch_message_on_commit() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO '' AS $$
DECLARE v_message text; v_chat text;
BEGIN
    IF TG_TABLE_NAME = 'messages' THEN
        v_message := NEW.id;
    ELSIF TG_OP = 'DELETE' THEN
        v_message := OLD.message_id;
    ELSE
        v_message := NEW.message_id;
    END IF;
    IF EXISTS (SELECT 1 FROM chat.message_marks k WHERE k.xact = pg_current_xact_id() AND k.message_id = v_message)
       OR EXISTS (SELECT 1 FROM chat.message_events e
                   WHERE e.message_id = v_message AND e.ev IS NOT NULL AND e.xmin = pg_current_xact_id()::xid) THEN
        RETURN NULL;
    END IF;
    SELECT m.chat_id INTO v_chat FROM chat.messages m WHERE m.id = v_message;
    IF v_chat IS NOT NULL THEN
        PERFORM chat.mark_message_changed(v_message, v_chat);
    END IF;
    RETURN NULL;
END $$;

REVOKE ALL ON FUNCTION chat.take_ev(text, bigint), chat.number_messages(text[]), chat.number_marked_message(),
  chat.mark_message_changed(text, text), chat.note_message_change() FROM PUBLIC, anon, authenticated, service_role;
