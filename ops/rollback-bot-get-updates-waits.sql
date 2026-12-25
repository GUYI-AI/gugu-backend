-- Rollback of 20261225113000_bot_get_updates_waits.sql: chat_private.bot_api_get_updates as 20261220190000_bots_as_agents
-- defined it, and the signal's functions, triggers and columns dropped. Roll back the bot-api edge function of this release
-- with it: against this database its waits are paced at 30 seconds (429) and never signalled. No message is lost either way:
-- what a bot has confirmed (chat.message_deliveries, chat.bot_polls.returned) is untouched.
BEGIN;
SET LOCAL lock_timeout = '5s';
SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('gugu:foundation-install:v1', 0));
DO $order$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM gugu_install.releases WHERE version = '20261225113000_bot_get_updates_waits')
       OR EXISTS (SELECT 1 FROM gugu_install.releases WHERE version <> 'foundation-v1' AND version > '20261225113000_bot_get_updates_waits') THEN
        RAISE EXCEPTION '20261225113000_bot_get_updates_waits rollback requires its release and no later release';
    END IF;
END $order$;

DROP TRIGGER message_agent_wakes_signal_bot ON chat.message_agent_wakes;
DROP TRIGGER bot_tokens_signal_bot ON identity.bot_tokens;
DROP FUNCTION chat_private.signal_bot_wake();
DROP FUNCTION chat_private.signal_bot_token();

CREATE OR REPLACE FUNCTION chat_private.bot_api_get_updates(p_bot text, p_home text, p_args jsonb) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
    v_poll chat.bot_polls%ROWTYPE;
    v_polled boolean;
    v_offset bigint;
    v_limit integer;
    v_chat text;
    v_confirmed text;
    v_after bigint;
    v_rows jsonb := '[]';
    v_wait integer;
BEGIN
    IF COALESCE(p_args->>'offset', '') !~ '^(-?[0-9]{1,18})?$' OR COALESCE(p_args->>'limit', '') !~ '^([0-9]{1,9})?$' THEN
        RETURN chat_private.bot_api_error(400, 'Bad Request: offset and limit must be integers');
    END IF;
    v_offset := NULLIF(p_args->>'offset', '')::bigint;
    v_limit := LEAST(GREATEST(COALESCE(NULLIF(p_args->>'limit', '')::integer, 100), 1), 100);

    SELECT * INTO v_poll FROM chat.bot_polls p WHERE p.agent_user_id = p_bot FOR UPDATE;
    v_polled := FOUND;
    IF v_polled AND v_offset > 0 THEN
        -- In seq order within each chat: a read position stops below a wake still unread.
        FOR v_chat, v_confirmed IN SELECT m.chat_id, m.id FROM chat.messages m
                                    WHERE m.id = ANY (v_poll.returned) AND m.ingest_seq < v_offset ORDER BY m.chat_id, m.seq LOOP
            PERFORM identity.mark_read_on_deliver(v_chat, v_confirmed, p_bot);
        END LOOP;
        UPDATE chat.bot_polls p SET returned = ARRAY(SELECT m.id FROM chat.messages m
                                                      WHERE m.id = ANY (v_poll.returned) AND m.ingest_seq >= v_offset)
         WHERE p.agent_user_id = p_bot;
    END IF;
    IF v_polled AND v_poll.polled_at > now() - interval '30 seconds' THEN
        v_wait := GREATEST(1, ceil(extract(epoch FROM v_poll.polled_at + interval '30 seconds' - now()))::integer);
        RETURN chat_private.bot_api_error(429, 'Too Many Requests: retry after ' || v_wait, v_wait);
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

    INSERT INTO chat.bot_polls (agent_user_id, polled_at, returned)
    VALUES (p_bot, now(), ARRAY(SELECT r->>'id' FROM jsonb_array_elements(v_rows) r))
    ON CONFLICT (agent_user_id) DO UPDATE SET polled_at = EXCLUDED.polled_at, returned = EXCLUDED.returned;
    RETURN jsonb_build_object('ok', true, 'result', COALESCE(
        (SELECT jsonb_agg(chat_private.bot_api_message(r, p_bot) ORDER BY t.ord)
           FROM jsonb_array_elements(v_rows) WITH ORDINALITY AS t(r, ord)), '[]'::jsonb));
END;
$$;
REVOKE ALL ON FUNCTION chat_private.bot_api_get_updates(text, text, jsonb) FROM PUBLIC, anon, authenticated, service_role;

DROP FUNCTION chat_private.bot_api_signal(text);
ALTER TABLE chat.bot_polls DROP COLUMN wait_id, DROP COLUMN wait_until, DROP COLUMN short_polled_at;

DELETE FROM gugu_install.releases WHERE version = '20261225113000_bot_get_updates_waits';
NOTIFY pgrst, 'reload schema';
COMMIT;
