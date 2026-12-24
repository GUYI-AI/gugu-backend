-- A group bot sends at most 20 messages a minute, documents included, counted over its group and that group's topics
-- (https://core.telegram.org/bots/faq#my-bot-is-hitting-limits-how-do-i-avoid-this). The limit belongs to the Bot API:
-- what a bot writes goes through the send every agent uses, which has none.
-- Rollback: ops/rollback-bot-send-rate-limit.sql
SET LOCAL lock_timeout = '5s';

-- NULL when the bot may send now, else the 429 with the seconds until it may. The lock holds to the end of the call's
-- transaction, so sends in parallel are counted one after another.
CREATE FUNCTION chat_private.bot_api_send_limit(p_bot text) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
    v_count integer;
    v_oldest timestamptz;
    v_wait integer;
    v_now timestamptz;
BEGIN
    PERFORM pg_advisory_xact_lock(hashtextextended('chat.bot_api.send:' || p_bot, 0));
    -- The clock after the lock: a send that waited here would otherwise count from before the ones it waited for.
    v_now := clock_timestamp();
    -- A bot sits only in its group and that group's topics, so all it sent is what it sent there.
    SELECT count(*), min(m.created_at) INTO v_count, v_oldest FROM chat.messages m
     WHERE m.sender_user_id = p_bot AND m.created_at > v_now - interval '1 minute';
    IF v_count < 20 THEN RETURN NULL; END IF;
    v_wait := GREATEST(1, ceil(extract(epoch FROM v_oldest + interval '1 minute' - v_now))::integer);
    RETURN chat_private.bot_api_error(429, 'Too Many Requests: retry after ' || v_wait, v_wait);
END;
$$;
REVOKE ALL ON FUNCTION chat_private.bot_api_send_limit(text) FROM PUBLIC, anon, authenticated, service_role;

-- The entry asks before each method that sends, and before a document's bytes are read ('_upload').
DO $call$
DECLARE
    def text := pg_get_functiondef('chat.bot_api_call(text,text,jsonb)'::regprocedure);
    patch record;
BEGIN
    FOR patch IN SELECT * FROM (VALUES
        ('chat_private.bot_api_send_message(v_bot, COALESCE(p_args, ''{}''::jsonb))'),
        ('chat_private.bot_api_send_document(v_bot, COALESCE(p_args, ''{}''::jsonb))'),
        ('chat_private.bot_api_upload(v_bot)')
    ) AS sends(call)
    LOOP
        IF (length(def) - length(replace(def, ' THEN ' || patch.call, ''))) / length(' THEN ' || patch.call) <> 1 THEN
            RAISE EXCEPTION 'Unexpected chat.bot_api_call definition';
        END IF;
        def := replace(def, ' THEN ' || patch.call,
            ' THEN COALESCE(chat_private.bot_api_send_limit(v_bot), ' || patch.call || ')');
    END LOOP;
    EXECUTE def;
END $call$;
