-- GET …/bot-api/bot/hasPending?id=<bot id>: whether a bot has updates waiting, answered without its token, so that a
-- watcher script which must hold no secret (an agent platform's hook) can decide when to wake the agent. The answer is
-- one boolean about a public id: no content, nothing confirmed or consumed, and it does not count as the bot polling
-- (chat.bot_polls is not touched, so a waiting getUpdates is never ended by it). An id that is no bot, a removed or
-- switched-off bot and a bot with no seat answer false.
-- What is pending is what getUpdates would hand out (the same pull, one row a chat). It is computed at most once in
-- five seconds a bot; calls in between get the stored answer.
-- Rollback: ops/rollback-bot-pending-check.sql.
SET LOCAL lock_timeout='5s';

ALTER TABLE identity.bot_tokens
    ADD COLUMN pending boolean NOT NULL DEFAULT false,
    ADD COLUMN pending_checked_at timestamptz;

CREATE FUNCTION chat.bot_api_pending(p_bot_number bigint) RETURNS boolean
    LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
    v_bot text;
    v_home text;
    v_chat text;
    v_after bigint;
    v_pending boolean := false;
    claims text := current_setting('request.jwt.claims', true);
    sub text := current_setting('request.jwt.claim.sub', true);
BEGIN
    SELECT t.agent_user_id, t.chat_id INTO v_bot, v_home
      FROM identity.users u
      JOIN identity.bot_tokens t ON t.agent_user_id = u.id AND t.disabled_at IS NULL
     WHERE u.mycel_id = p_bot_number AND u.removed_at IS NULL;
    IF v_bot IS NULL THEN RETURN false; END IF;

    -- One caller claims the next computation; another at the same moment waits on the row and then reads the answer.
    UPDATE identity.bot_tokens t SET pending_checked_at = now()
     WHERE t.agent_user_id = v_bot AND (t.pending_checked_at IS NULL OR t.pending_checked_at <= now() - interval '5 seconds');
    IF NOT FOUND THEN RETURN (SELECT t.pending FROM identity.bot_tokens t WHERE t.agent_user_id = v_bot); END IF;

    IF EXISTS (SELECT 1 FROM chat.active_members m WHERE m.chat_id = v_home AND m.user_id = v_bot) THEN
        PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', v_bot, 'role', 'authenticated')::text, true);
        PERFORM set_config('request.jwt.claim.sub', v_bot, true);
        FOR v_chat IN SELECT chat_private.bot_api_chats(v_bot, v_home) LOOP
            -- The same 24 hours getUpdates keeps. Assigned every round: a chat with no older message has none.
            v_after := (SELECT m.seq FROM chat.messages m
                         WHERE m.chat_id = v_chat AND m.created_at <= now() - interval '24 hours'
                         ORDER BY m.created_at DESC LIMIT 1);
            v_pending := EXISTS (SELECT 1 FROM identity.pull_agent_inbox_v2(v_bot, v_chat, v_after, 1));
            EXIT WHEN v_pending;
        END LOOP;
        PERFORM set_config('request.jwt.claims', COALESCE(claims, ''), true), set_config('request.jwt.claim.sub', COALESCE(sub, ''), true);
    END IF;

    UPDATE identity.bot_tokens t SET pending = v_pending WHERE t.agent_user_id = v_bot;
    RETURN v_pending;
END;
$$;
REVOKE ALL ON FUNCTION chat.bot_api_pending(bigint) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION chat.bot_api_pending(bigint) TO service_role;
SELECT identity.rate_limit('chat.bot_api_pending', 'default');

NOTIFY pgrst, 'reload schema';
