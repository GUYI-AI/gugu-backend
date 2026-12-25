-- getUpdates with timeout > 0 waits (long polling, https://core.telegram.org/bots/api#getupdates): the bot-api edge
-- function reads once, and reads again when this database signals the bot, for at most 50 seconds.
--   Signal    chat_private.bot_api_signal broadcasts the bot's id, and nothing else, on the private Realtime topic
--             'gugu:bot-updates'. No policy on realtime.messages names that topic, so no client can read or send on it;
--             the edge function joins it as the service role. It is sent when a message wakes a bot (the row in
--             chat.message_agent_wakes, the one place that decides it), when a bot's token is replaced, disabled or
--             deleted, and when a later wait takes an earlier one's place.
--   Reading   A signal only means "look again". Each look is chat.bot_api_call as before, a transaction of its own, so
--             the token, the switch and the bot's seat are decided again by every read, and no lock or connection is
--             held in between. A signal that is lost loses no message: it stays unread until an offset confirms it.
--   One wait  chat.bot_polls names the wait that stands (wait_id, wait_until). A later one replaces it; the earlier one
--             is refused 409 when it looks again, as Telegram refuses it.
--   Pace      timeout = 0 keeps one call every 30 seconds (429 sooner), now counted between such calls only
--             (short_polled_at): a library's last call after waiting confirms its offset with timeout = 0.
-- What is confirmed, and when, is unchanged. polled_at is still the bot's last call, whichever kind.
-- Rollback: ops/rollback-bot-get-updates-waits.sql.
SET LOCAL lock_timeout = '5s';

ALTER TABLE chat.bot_polls ADD COLUMN wait_id uuid, ADD COLUMN wait_until timestamptz, ADD COLUMN short_polled_at timestamptz;
-- A bot that polls now keeps its pace.
UPDATE chat.bot_polls SET short_polled_at = polled_at;

CREATE FUNCTION chat_private.bot_api_signal(p_bot text) RETURNS void
    LANGUAGE sql SECURITY DEFINER SET search_path = '' AS $$
  SELECT realtime.send(jsonb_build_object('bot', p_bot), 'updates', 'gugu:bot-updates', true)
$$;
REVOKE ALL ON FUNCTION chat_private.bot_api_signal(text) FROM PUBLIC, anon, authenticated, service_role;

CREATE FUNCTION chat_private.signal_bot_wake() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
BEGIN
    IF identity.is_bot(NEW.agent_user_id) THEN PERFORM chat_private.bot_api_signal(NEW.agent_user_id); END IF;
    RETURN NULL;
END;
$$;
REVOKE ALL ON FUNCTION chat_private.signal_bot_wake() FROM PUBLIC, anon, authenticated, service_role;
CREATE TRIGGER message_agent_wakes_signal_bot AFTER INSERT ON chat.message_agent_wakes
    FOR EACH ROW EXECUTE FUNCTION chat_private.signal_bot_wake();

CREATE FUNCTION chat_private.signal_bot_token() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
BEGIN
    PERFORM chat_private.bot_api_signal(OLD.agent_user_id);
    RETURN NULL;
END;
$$;
REVOKE ALL ON FUNCTION chat_private.signal_bot_token() FROM PUBLIC, anon, authenticated, service_role;
CREATE TRIGGER bot_tokens_signal_bot AFTER UPDATE OF token_hash, disabled_at OR DELETE ON identity.bot_tokens
    FOR EACH ROW EXECUTE FUNCTION chat_private.signal_bot_token();

-- p_args: offset and limit, as Telegram's; from the edge function only: wait (this wait's id) with seconds, and again
-- when it looks once more.
CREATE OR REPLACE FUNCTION chat_private.bot_api_get_updates(p_bot text, p_home text, p_args jsonb) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
    v_poll chat.bot_polls%ROWTYPE;
    v_offset bigint;
    v_limit integer;
    v_chat text;
    v_confirmed text;
    v_after bigint;
    v_rows jsonb := '[]';
    v_left integer;
    v_wait uuid := (p_args->>'wait')::uuid;
    v_again boolean := COALESCE((p_args->>'again')::boolean, false);
BEGIN
    IF COALESCE(p_args->>'offset', '') !~ '^(-?[0-9]{1,18})?$' OR COALESCE(p_args->>'limit', '') !~ '^([0-9]{1,9})?$' THEN
        RETURN chat_private.bot_api_error(400, 'Bad Request: offset and limit must be integers');
    END IF;
    v_offset := NULLIF(p_args->>'offset', '')::bigint;
    v_limit := LEAST(GREATEST(COALESCE(NULLIF(p_args->>'limit', '')::integer, 100), 1), 100);

    -- The row is there before it is locked: of two first calls at once, the second waits here and sees the first's wait.
    INSERT INTO chat.bot_polls (agent_user_id, polled_at) VALUES (p_bot, now()) ON CONFLICT DO NOTHING;
    SELECT * INTO v_poll FROM chat.bot_polls p WHERE p.agent_user_id = p_bot FOR UPDATE;
    -- A wait looking again: it still stands only while no later one has taken its place.
    IF v_again AND v_poll.wait_id IS DISTINCT FROM v_wait THEN
        RETURN chat_private.bot_api_error(409, 'Conflict: terminated by other getUpdates request; make sure that only one bot instance is running');
    END IF;
    IF v_offset > 0 THEN
        -- In seq order within each chat: a read position stops below a wake still unread.
        FOR v_chat, v_confirmed IN SELECT m.chat_id, m.id FROM chat.messages m
                                    WHERE m.id = ANY (v_poll.returned) AND m.ingest_seq < v_offset ORDER BY m.chat_id, m.seq LOOP
            PERFORM identity.mark_read_on_deliver(v_chat, v_confirmed, p_bot);
        END LOOP;
        UPDATE chat.bot_polls p SET returned = ARRAY(SELECT m.id FROM chat.messages m
                                                      WHERE m.id = ANY (v_poll.returned) AND m.ingest_seq >= v_offset)
         WHERE p.agent_user_id = p_bot;
    END IF;
    IF v_wait IS NULL AND v_poll.short_polled_at > now() - interval '30 seconds' THEN
        v_left := GREATEST(1, ceil(extract(epoch FROM v_poll.short_polled_at + interval '30 seconds' - now()))::integer);
        RETURN chat_private.bot_api_error(429, 'Too Many Requests: retry after ' || v_left, v_left);
    END IF;

    FOR v_chat IN SELECT chat_private.bot_api_chats(p_bot, p_home) LOOP
        SELECT m.seq INTO v_after FROM chat.messages m
         WHERE m.chat_id = v_chat AND m.created_at <= now() - interval '24 hours'
         ORDER BY m.created_at DESC LIMIT 1;
        v_rows := v_rows || COALESCE((SELECT jsonb_agg(to_jsonb(p) || jsonb_build_object('ingest_seq', m.ingest_seq))
                                        FROM identity.pull_agent_inbox_v2(p_bot, v_chat, v_after, v_limit) p
                                        JOIN chat.messages m ON m.id = p.id), '[]');
    END LOOP;
    SELECT COALESCE(jsonb_agg(r ORDER BY (r->>'ingest_seq')::bigint), '[]') INTO v_rows
      FROM (SELECT r FROM jsonb_array_elements(v_rows) r ORDER BY (r->>'ingest_seq')::bigint LIMIT v_limit) picked;

    -- Nothing yet: the wait goes on as it was claimed, and nothing is written.
    IF v_again AND v_rows = '[]' THEN RETURN jsonb_build_object('ok', true, 'result', v_rows); END IF;
    INSERT INTO chat.bot_polls AS p (agent_user_id, polled_at, returned, wait_id, wait_until, short_polled_at)
    VALUES (p_bot, now(), ARRAY(SELECT r->>'id' FROM jsonb_array_elements(v_rows) r),
            CASE WHEN v_rows = '[]' THEN v_wait END, now() + make_interval(secs => (p_args->>'seconds')::integer),
            CASE WHEN v_wait IS NULL THEN now() END)
    ON CONFLICT (agent_user_id) DO UPDATE SET polled_at = EXCLUDED.polled_at, returned = EXCLUDED.returned,
        wait_id = CASE WHEN v_wait IS NULL THEN p.wait_id ELSE EXCLUDED.wait_id END,
        wait_until = CASE WHEN v_wait IS NULL THEN p.wait_until ELSE EXCLUDED.wait_until END,
        short_polled_at = COALESCE(EXCLUDED.short_polled_at, p.short_polled_at);
    -- An earlier wait may still stand: signalled, it looks again and learns that this one took its place.
    IF NOT v_again AND v_wait IS NOT NULL AND v_poll.wait_id IS NOT NULL AND v_poll.wait_until > now() THEN
        PERFORM chat_private.bot_api_signal(p_bot);
    END IF;
    RETURN jsonb_build_object('ok', true, 'result', COALESCE(
        (SELECT jsonb_agg(chat_private.bot_api_message(r, p_bot) ORDER BY t.ord)
           FROM jsonb_array_elements(v_rows) WITH ORDINALITY AS t(r, ord)), '[]'::jsonb));
END;
$$;
REVOKE ALL ON FUNCTION chat_private.bot_api_get_updates(text, text, jsonb) FROM PUBLIC, anon, authenticated, service_role;
