-- A bot answered by a Grok Bot is woken by this database: when a message wakes the bot, a signed POST goes to the
-- webhook routine the Bot registered through the bot's MCP connector (…/bot-api/bot<token>/mcp). The POST says only that
-- messages wait; the Bot reads them through the connector. A bot with no row here is untouched.
--   Address   Only a Grok Bot routine's: https://api2.cursor.sh/automations/webhook/<id>. The column refuses anything
--             else, so the database never sends to an address a user chose freely.
--   Signature Authorization: t=<unix seconds>,v1=<hex HMAC-SHA256(key, "<t>.<raw body>")>; the key is issued here.
--   Pace      While a wake has not been followed by a read of the bot, no other is sent for five minutes.
--   Sending   pg_net queues the request in the sending transaction and sends it after commit. Queuing raises only if
--             pg_net itself cannot take a row; that is not caught, as it would mean the database is broken.
-- A replaced token or a deleted bot drops the row. Rollback: ops/rollback-bot-wake-hooks.sql.
SET LOCAL lock_timeout = '5s';

CREATE TABLE chat.bot_wake_hooks (
    agent_user_id text PRIMARY KEY REFERENCES identity.users(id) ON DELETE CASCADE,
    key text NOT NULL,
    url text CHECK (url ~ '^https://api2\.cursor\.sh/automations/webhook/[A-Za-z0-9_-]{1,200}$'),
    pushed_at timestamptz
);
ALTER TABLE chat.bot_wake_hooks ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE chat.bot_wake_hooks FROM PUBLIC, anon, authenticated, service_role;

-- The edge function's, for the bot whose token it has checked. Without p_url: a new key, returned this once, and no
-- address until one is set again. With p_url: the routine to wake from now on.
CREATE FUNCTION chat.bot_api_wake_hook(p_bot text, p_url text DEFAULT NULL) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
    v_key text;
BEGIN
    IF NOT identity.is_bot(p_bot) THEN
        RETURN jsonb_build_object('ok', false, 'error_code', 404, 'description', 'Not Found');
    END IF;
    IF p_url IS NULL THEN
        v_key := encode(extensions.gen_random_bytes(32), 'hex');
        INSERT INTO chat.bot_wake_hooks (agent_user_id, key) VALUES (p_bot, v_key)
        ON CONFLICT (agent_user_id) DO UPDATE SET key = EXCLUDED.key, url = NULL, pushed_at = NULL;
        RETURN jsonb_build_object('ok', true, 'result', jsonb_build_object('key', v_key));
    END IF;
    UPDATE chat.bot_wake_hooks h SET url = p_url, pushed_at = NULL
     WHERE h.agent_user_id = p_bot AND p_url ~ '^https://api2\.cursor\.sh/automations/webhook/[A-Za-z0-9_-]{1,200}$';
    IF NOT FOUND THEN
        RETURN jsonb_build_object('ok', false, 'error_code', 400, 'description',
            'Bad Request: ask for a key first, and give a Grok Bot routine webhook URL (https://api2.cursor.sh/automations/webhook/…)');
    END IF;
    RETURN jsonb_build_object('ok', true, 'result', true);
END;
$$;
REVOKE ALL ON FUNCTION chat.bot_api_wake_hook(text, text) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION chat.bot_api_wake_hook(text, text) TO service_role;
SELECT identity.rate_limit('chat.bot_api_wake_hook', 'default');

CREATE FUNCTION chat_private.push_bot_wake_hook() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
    v_url text;
    v_key text;
    v_time text := floor(extract(epoch FROM clock_timestamp()))::bigint::text;
    v_body jsonb := jsonb_build_object('text', 'Gugu: new messages for your bot. Call next_event.');
BEGIN
    UPDATE chat.bot_wake_hooks h SET pushed_at = now()
     WHERE h.agent_user_id = NEW.agent_user_id AND h.url IS NOT NULL
       AND (h.pushed_at IS NULL OR h.pushed_at <= now() - interval '5 minutes'
            OR EXISTS (SELECT 1 FROM chat.bot_polls p WHERE p.agent_user_id = h.agent_user_id AND p.polled_at > h.pushed_at))
       AND EXISTS (SELECT 1 FROM identity.bot_tokens t WHERE t.agent_user_id = h.agent_user_id AND t.disabled_at IS NULL)
    RETURNING h.url, h.key INTO v_url, v_key;
    IF v_url IS NOT NULL THEN
        -- pg_net sends the body as this text, so this is what is signed.
        PERFORM net.http_post(url := v_url, body := v_body, timeout_milliseconds := 10000, headers := jsonb_build_object(
            'Content-Type', 'application/json', 'Authorization', 't=' || v_time || ',v1='
            || encode(extensions.hmac(v_time || '.' || v_body::text, v_key, 'sha256'), 'hex')));
    END IF;
    RETURN NULL;
END;
$$;
REVOKE ALL ON FUNCTION chat_private.push_bot_wake_hook() FROM PUBLIC, anon, authenticated, service_role;
CREATE TRIGGER message_agent_wakes_push_hook AFTER INSERT ON chat.message_agent_wakes
    FOR EACH ROW EXECUTE FUNCTION chat_private.push_bot_wake_hook();

CREATE FUNCTION chat_private.drop_bot_wake_hook() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
BEGIN
    DELETE FROM chat.bot_wake_hooks WHERE agent_user_id = OLD.agent_user_id;
    RETURN NULL;
END;
$$;
REVOKE ALL ON FUNCTION chat_private.drop_bot_wake_hook() FROM PUBLIC, anon, authenticated, service_role;
CREATE TRIGGER bot_tokens_drop_wake_hook AFTER UPDATE OF token_hash OR DELETE ON identity.bot_tokens
    FOR EACH ROW EXECUTE FUNCTION chat_private.drop_bot_wake_hook();

NOTIFY pgrst, 'reload schema';
