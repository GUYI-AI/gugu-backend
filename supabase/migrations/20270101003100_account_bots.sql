-- A bot is its creator's, not one group's: connected once, its owner adds it to any group they may add an agent to,
-- as any agent of theirs. Until now one rule bound it to the group it was created in (chat.bot_may_sit), and the Bot
-- API read only that group.
--   Seat:    a bot holds seats in groups and their topics, as many as its owner adds it to; never in a private chat.
--            Who may add it, the approval queue, the invite policy and each group's limits are the agents' own.
--   Read:    getUpdates, getMe, deleteWebhook and hasPending cover every chat the bot sits in.
--   Create:  identity.create_bot makes one with no group; create_group_bot(_v2) is that and an add, as before.
--   Manage:  identity.my_bots_v2 lists a creator's bots with the groups each is in. identity.my_bots keeps its shape
--            for released clients, which read home_chat_id as a chat they can open: a group the creator is in (where
--            the bot was created, else its first); a bot with none is left out (their parser refuses a row without one).
--            chat.group_bots lists the bots seated or waiting in the group; its creator alone also sees one removed from
--            the group it was created in (a released client adds it back from there).
--   Limits:  create_bot makes an agent, so the account's agent_total cap (users_resource_growth) counts it.
-- identity.bot_tokens.chat_id stays as the group a bot was created in, NULL for one created on its own; it grants
-- nothing, and deleting that group no longer takes the bot with it.
-- Rollback: ops/rollback-account-bots.sql.
SET LOCAL lock_timeout = '5s';

ALTER TABLE identity.bot_tokens ALTER COLUMN chat_id DROP NOT NULL;
ALTER TABLE identity.bot_tokens
    DROP CONSTRAINT bot_tokens_chat_id_fkey,
    ADD CONSTRAINT bot_tokens_chat_id_fkey FOREIGN KEY (chat_id) REFERENCES chat.chats(id) ON DELETE SET NULL;

-- ── Seats ───────────────────────────────────────────────────────────────────────────────────────────────────────────
-- Still asked by the seat trigger (chat.bot_seat_home_only) and chat.group_add_denial; their refusal keeps its code,
-- which released clients put into words.
CREATE OR REPLACE FUNCTION chat.bot_may_sit(p_user_id text, p_chat_id text) RETURNS boolean
    LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT NOT identity.is_bot(p_user_id)
      OR EXISTS (SELECT 1 FROM chat.chats c WHERE c.id = p_chat_id AND c.kind IN ('group', 'topic'))
$$;
REVOKE ALL ON FUNCTION chat.bot_may_sit(text, text) FROM PUBLIC, anon, authenticated, service_role;

-- ── Read ────────────────────────────────────────────────────────────────────────────────────────────────────────────
CREATE FUNCTION chat_private.bot_api_chats(p_bot text) RETURNS SETOF text
    LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT c.id FROM chat.active_members cm JOIN chat.chats c ON c.id = cm.chat_id
   WHERE cm.user_id = p_bot AND c.kind IN ('group', 'topic')
$$;
REVOKE ALL ON FUNCTION chat_private.bot_api_chats(text) FROM PUBLIC, anon, authenticated, service_role;

CREATE FUNCTION chat_private.bot_api_get_me(p_bot text) RETURNS jsonb
    LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT jsonb_build_object('ok', true, 'result', jsonb_build_object(
      'id', u.gugu_number, 'is_bot', true, 'first_name', u.display_name,
      'can_join_groups', true,
      -- True while any of its groups sends it everything: the bot then picks out what is for it, in each.
      'can_read_all_group_messages', EXISTS (SELECT 1 FROM chat.active_members m JOIN chat.chats c ON c.id = m.chat_id
                                              WHERE m.user_id = p_bot AND c.kind = 'group' AND m.listen_mode = 'active'),
      'supports_inline_queries', false))
    FROM identity.users u WHERE u.id = p_bot
$$;
REVOKE ALL ON FUNCTION chat_private.bot_api_get_me(text) FROM PUBLIC, anon, authenticated, service_role;

-- getUpdates is patched where it is installed: it no longer takes a home, and reads every chat the bot sits in. An offset
-- confirms only in those: a message handed out from a group the bot has since left cannot be marked read for it, and
-- the refusal would fail every later poll, for its other groups too.
DO $updates$
DECLARE
    def text := pg_get_functiondef('chat_private.bot_api_get_updates(text,text,jsonb)'::regprocedure);
    anchors constant text[] := ARRAY['p_bot text, p_home text, p_args jsonb', 'chat_private.bot_api_chats(p_bot, p_home)',
        'AND m.ingest_seq < v_offset '];
    replacements constant text[] := ARRAY['p_bot text, p_args jsonb', 'chat_private.bot_api_chats(p_bot)',
        'AND m.ingest_seq < v_offset AND m.chat_id IN (SELECT chat_private.bot_api_chats(p_bot)) '];
BEGIN
    FOR i IN 1 .. cardinality(anchors) LOOP
        IF (length(def) - length(replace(def, anchors[i], ''))) / length(anchors[i]) <> 1 THEN
            RAISE EXCEPTION 'Unexpected chat_private.bot_api_get_updates definition (edit %)', i;
        END IF;
        def := replace(def, anchors[i], replacements[i]);
    END LOOP;
    EXECUTE def;
END $updates$;
REVOKE ALL ON FUNCTION chat_private.bot_api_get_updates(text, jsonb) FROM PUBLIC, anon, authenticated, service_role;

CREATE FUNCTION chat_private.bot_api_drop_pending(p_bot text) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
    v_wake record;
BEGIN
    -- One by one in seq order: a read position stops below a wake still unread (mark_read_on_deliver's gap rule).
    FOR v_wake IN SELECT m.chat_id, m.id FROM chat.message_agent_wakes w
                    JOIN chat.messages m ON m.id = w.message_id
                    JOIN chat.chat_members cm ON cm.chat_id = m.chat_id AND cm.user_id = p_bot
                   WHERE w.agent_user_id = p_bot AND m.seq > cm.last_read_seq
                     AND m.chat_id IN (SELECT chat_private.bot_api_chats(p_bot))
                   ORDER BY m.chat_id, m.seq LOOP
        PERFORM identity.mark_read_on_deliver(v_wake.chat_id, v_wake.id, p_bot);
    END LOOP;
    UPDATE chat.bot_polls p SET returned = '{}' WHERE p.agent_user_id = p_bot;
END;
$$;
REVOKE ALL ON FUNCTION chat_private.bot_api_drop_pending(text) FROM PUBLIC, anon, authenticated, service_role;

CREATE FUNCTION chat_private.bot_api_delete_webhook(p_bot text, p_args jsonb) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
BEGIN
    IF lower(COALESCE(p_args->>'drop_pending_updates', 'false')) NOT IN ('false', '0', 'true', '1') THEN
        RETURN chat_private.bot_api_error(400, 'Bad Request: drop_pending_updates must be a Boolean');
    END IF;
    IF lower(p_args->>'drop_pending_updates') IN ('true', '1') THEN PERFORM chat_private.bot_api_drop_pending(p_bot); END IF;
    RETURN jsonb_build_object('ok', true, 'result', true, 'description', 'Webhook is already deleted');
END;
$$;
REVOKE ALL ON FUNCTION chat_private.bot_api_delete_webhook(text, jsonb) FROM PUBLIC, anon, authenticated, service_role;

DO $call$
DECLARE
    def text := pg_get_functiondef('chat.bot_api_call(text,text,jsonb)'::regprocedure);
    anchors constant text[] := ARRAY[
$a$    v_home text;
$a$,
$a$t.chat_id, t.disabled_at IS NOT NULL INTO v_bot, v_home, v_disabled$a$,
$a$    -- Its home group, while it has a seat there; removed, it reads nothing (getUpdates answers []).
    IF NOT EXISTS (SELECT 1 FROM chat.active_members m WHERE m.chat_id = v_home AND m.user_id = v_bot) THEN v_home := NULL; END IF;
$a$,
$a$chat_private.bot_api_get_me(v_bot, v_home)$a$,
$a$chat_private.bot_api_get_updates(v_bot, v_home, $a$,
$a$chat_private.bot_api_delete_webhook(v_bot, v_home, $a$];
    replacements constant text[] := ARRAY[
        '',
        't.disabled_at IS NOT NULL INTO v_bot, v_disabled',
        '',
        'chat_private.bot_api_get_me(v_bot)',
        'chat_private.bot_api_get_updates(v_bot, ',
        'chat_private.bot_api_delete_webhook(v_bot, '];
BEGIN
    FOR i IN 1 .. cardinality(anchors) LOOP
        IF (length(def) - length(replace(def, anchors[i], ''))) / length(anchors[i]) <> 1 THEN
            RAISE EXCEPTION 'Unexpected chat.bot_api_call definition (edit %)', i;
        END IF;
        def := replace(def, anchors[i], replacements[i]);
    END LOOP;
    EXECUTE def;
END $call$;
REVOKE ALL ON FUNCTION chat.bot_api_call(text, text, jsonb) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION chat.bot_api_call(text, text, jsonb) TO service_role;

-- hasPending asks the same of every chat the bot sits in; with no seat there is none, and it answers false.
CREATE OR REPLACE FUNCTION chat.bot_api_pending(p_bot_number bigint) RETURNS boolean
    LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
    v_bot text;
    v_chat text;
    v_after bigint;
    v_pending boolean := false;
    claims text := current_setting('request.jwt.claims', true);
    sub text := current_setting('request.jwt.claim.sub', true);
BEGIN
    SELECT t.agent_user_id INTO v_bot
      FROM identity.users u
      JOIN identity.bot_tokens t ON t.agent_user_id = u.id AND t.disabled_at IS NULL
     WHERE u.mycel_id = p_bot_number AND u.removed_at IS NULL;
    IF v_bot IS NULL THEN RETURN false; END IF;

    -- One caller claims the next computation; another at the same moment waits on the row and then reads the answer.
    UPDATE identity.bot_tokens t SET pending_checked_at = now()
     WHERE t.agent_user_id = v_bot AND (t.pending_checked_at IS NULL OR t.pending_checked_at <= now() - interval '5 seconds');
    IF NOT FOUND THEN RETURN (SELECT t.pending FROM identity.bot_tokens t WHERE t.agent_user_id = v_bot); END IF;

    PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', v_bot, 'role', 'authenticated')::text, true);
    PERFORM set_config('request.jwt.claim.sub', v_bot, true);
    FOR v_chat IN SELECT chat_private.bot_api_chats(v_bot) LOOP
        -- The same 24 hours getUpdates keeps. Assigned every round: a chat with no older message has none.
        v_after := (SELECT m.seq FROM chat.messages m
                     WHERE m.chat_id = v_chat AND m.created_at <= now() - interval '24 hours'
                     ORDER BY m.created_at DESC LIMIT 1);
        v_pending := EXISTS (SELECT 1 FROM identity.pull_agent_inbox_v2(v_bot, v_chat, v_after, 1));
        EXIT WHEN v_pending;
    END LOOP;
    PERFORM set_config('request.jwt.claims', COALESCE(claims, ''), true), set_config('request.jwt.claim.sub', COALESCE(sub, ''), true);

    UPDATE identity.bot_tokens t SET pending = v_pending WHERE t.agent_user_id = v_bot;
    RETURN v_pending;
END;
$$;
REVOKE ALL ON FUNCTION chat.bot_api_pending(bigint) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION chat.bot_api_pending(bigint) TO service_role;

DROP FUNCTION chat_private.bot_api_get_updates(text, text, jsonb);
DROP FUNCTION chat_private.bot_api_delete_webhook(text, text, jsonb);
DROP FUNCTION chat_private.bot_api_drop_pending(text, text);
DROP FUNCTION chat_private.bot_api_get_me(text, text);
DROP FUNCTION chat_private.bot_api_chats(text, text);

-- ── Create ──────────────────────────────────────────────────────────────────────────────────────────────────────────
-- The identity and token of a new bot of the caller's. p_chat_id is the group it is being created in, or NULL.
CREATE FUNCTION chat_private.new_bot(p_display_name text, p_origin text, p_chat_id text,
                                     OUT bot_user_id text, OUT bot_token text)
    LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
    v_owner text := (SELECT auth.uid()::text);
    v_name text := btrim(COALESCE(p_display_name, ''));
BEGIN
    IF v_owner IS NULL THEN RAISE EXCEPTION 'not authenticated' USING ERRCODE = '42501'; END IF;
    IF v_name = '' OR char_length(v_name) > 64 THEN
        RAISE EXCEPTION 'a bot needs a name of 1 to 64 characters' USING ERRCODE = '22023';
    END IF;
    bot_user_id := gen_random_uuid()::text;
    INSERT INTO identity.users (id, type, display_name, owner_user_id, mycel_id)
    VALUES (bot_user_id, 'agent', v_name, v_owner, nextval('identity.mycel_id_seq'));
    bot_token := identity.mint_bot_token(bot_user_id, p_chat_id);
    UPDATE identity.bot_tokens SET origin = identity.bot_origin(p_origin) WHERE agent_user_id = bot_user_id;
END;
$$;
REVOKE ALL ON FUNCTION chat_private.new_bot(text, text, text) FROM PUBLIC, anon, authenticated, service_role;

CREATE FUNCTION identity.create_bot(p_display_name text, p_origin text DEFAULT NULL)
    RETURNS TABLE(agent_user_id text, gugu_number integer, token text)
    LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
    v_bot text;
    v_token text;
BEGIN
    SELECT n.bot_user_id, n.bot_token INTO v_bot, v_token FROM chat_private.new_bot(p_display_name, p_origin, NULL) n;
    PERFORM hooks.agent_born(v_bot, NULL);
    RETURN QUERY SELECT v_bot, u.gugu_number, v_token FROM identity.users u WHERE u.id = v_bot;
END;
$$;
REVOKE ALL ON FUNCTION identity.create_bot(text, text) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION identity.create_bot(text, text) TO authenticated;
SELECT identity.rate_limit('identity.create_bot', 'default');

CREATE OR REPLACE FUNCTION identity.create_group_bot_v2(p_chat_id text, p_display_name text, p_origin text DEFAULT NULL, p_confirmed boolean DEFAULT false)
    RETURNS TABLE(agent_user_id text, gugu_number integer, token text)
    LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
    v_owner text := (SELECT auth.uid()::text);
    v_bot text;
    v_token text;
BEGIN
    IF NOT EXISTS (SELECT 1 FROM chat.chats c WHERE c.id = p_chat_id AND c.kind = 'group') THEN
        RAISE EXCEPTION 'bots are created in a group' USING ERRCODE = '22023', HINT = 'not_a_group';
    END IF;
    IF chat.is_chat_member(p_chat_id, v_owner) THEN -- anyone else is refused by add_group_agent_v2 below
        PERFORM chat.lock_lines(ARRAY[p_chat_id]); -- @@@line-first: the line before the rows of its owner that a new agent writes
    END IF;
    SELECT n.bot_user_id, n.bot_token INTO v_bot, v_token FROM chat_private.new_bot(p_display_name, p_origin, p_chat_id) n;
    PERFORM chat.add_group_agent_v2(p_chat_id, v_bot, NULL, v_owner, p_confirmed => p_confirmed);
    -- The same notice every new agent gives the installed extensions (20261217100000_principal_hooks).
    PERFORM hooks.agent_born(v_bot, p_chat_id);
    RETURN QUERY SELECT v_bot, u.gugu_number, v_token FROM identity.users u WHERE u.id = v_bot;
END;
$$;
REVOKE ALL ON FUNCTION identity.create_group_bot_v2(text, text, text, boolean) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION identity.create_group_bot_v2(text, text, text, boolean) TO authenticated;

-- ── Read for clients ────────────────────────────────────────────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION chat.group_bots(p_chat_id text)
    RETURNS TABLE(agent_user_id text, display_name text, avatar text, bio text, gugu_number integer, owner_user_id text,
                  seated boolean, listen_mode text, last_polled_at timestamptz, origin text, disabled boolean, pending boolean)
    LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
BEGIN
    PERFORM chat_private.require_readable(p_chat_id, (SELECT auth.uid()::text));
    RETURN QUERY
    -- Found from the group's own side (seats, queue, created here), never by reading every bot.
    WITH listed(id) AS (
        SELECT m.user_id FROM chat.active_members m WHERE m.chat_id = p_chat_id
        UNION SELECT r.requester_user_id FROM chat.group_join_requests r WHERE r.chat_id = p_chat_id AND r.status = 'pending'
        -- One removed from the group it was created in: its creator's to see, to add it back or manage it from there.
        UNION SELECT t.agent_user_id FROM identity.bot_tokens t JOIN identity.users o ON o.id = t.agent_user_id
         WHERE t.chat_id = p_chat_id AND o.owner_user_id = (SELECT auth.uid()::text))
    SELECT u.id, u.display_name, u.avatar, u.bio, u.gugu_number, u.owner_user_id, m.user_id IS NOT NULL, m.listen_mode, p.polled_at,
           t.origin, t.disabled_at IS NOT NULL, EXISTS (SELECT 1 FROM chat.group_join_requests r
               WHERE r.chat_id = p_chat_id AND r.requester_user_id = u.id AND r.status = 'pending')
      FROM listed l
      JOIN identity.bot_tokens t ON t.agent_user_id = l.id
      JOIN identity.users u ON u.id = t.agent_user_id AND u.removed_at IS NULL
      LEFT JOIN chat.active_members m ON m.chat_id = p_chat_id AND m.user_id = u.id
      LEFT JOIN chat.bot_polls p ON p.agent_user_id = u.id
     ORDER BY u.created_at, u.id;
END;
$$;
REVOKE ALL ON FUNCTION chat.group_bots(text) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION chat.group_bots(text) TO authenticated;

-- The caller's own bots, each with the groups it is in or waits to be let into.
CREATE FUNCTION identity.my_bots_v2()
    RETURNS TABLE(agent_user_id text, display_name text, avatar text, bio text, gugu_number integer,
                  last_polled_at timestamptz, origin text, disabled boolean, groups jsonb)
    LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT u.id, u.display_name, u.avatar, u.bio, u.gugu_number, p.polled_at, t.origin, t.disabled_at IS NOT NULL,
         COALESCE((SELECT jsonb_agg(jsonb_build_object('chat_id', g.chat_id, 'listen_mode', g.listen_mode,
                                                       'pending', g.pending) ORDER BY g.since, g.chat_id)
            FROM (SELECT m.chat_id, m.listen_mode, false AS pending, m.joined_at AS since
                    FROM chat.active_members m JOIN chat.chats c ON c.id = m.chat_id AND c.kind = 'group'
                   WHERE m.user_id = u.id
                  UNION ALL
                  SELECT r.chat_id, NULL, true, r.created_at FROM chat.group_join_requests r
                   WHERE r.requester_user_id = u.id AND r.status = 'pending') g), '[]'::jsonb)
    FROM identity.bot_tokens t
    JOIN identity.users u ON u.id = t.agent_user_id AND u.removed_at IS NULL AND u.owner_user_id = (SELECT auth.uid()::text)
    LEFT JOIN chat.bot_polls p ON p.agent_user_id = u.id
   ORDER BY u.created_at, u.id
$$;
REVOKE ALL ON FUNCTION identity.my_bots_v2() FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION identity.my_bots_v2() TO authenticated;
SELECT identity.rate_limit('identity.my_bots_v2', 'default');

CREATE OR REPLACE FUNCTION identity.my_bots()
    RETURNS TABLE(agent_user_id text, home_chat_id text, seated boolean, last_polled_at timestamptz, origin text,
                  disabled boolean)
    LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT b.agent_user_id, h.chat_id, chat.is_chat_member(h.chat_id, b.agent_user_id), b.last_polled_at, b.origin, b.disabled
    FROM identity.my_bots_v2() WITH ORDINALITY b(agent_user_id, display_name, avatar, bio, gugu_number, last_polled_at,
                                                  origin, disabled, groups, ord)
    JOIN identity.bot_tokens t ON t.agent_user_id = b.agent_user_id
   -- A group its creator is still in: where it was created, else the first it is in or waits for.
   CROSS JOIN LATERAL (
       SELECT c.chat_id FROM (SELECT t.chat_id, 0::bigint AS n
                              UNION ALL SELECT g.value->>'chat_id', g.n FROM jsonb_array_elements(b.groups) WITH ORDINALITY g(value, n)) c
        WHERE chat.is_chat_member(c.chat_id, (SELECT auth.uid()::text))
        ORDER BY c.n LIMIT 1) h
   ORDER BY b.ord
$$;
REVOKE ALL ON FUNCTION identity.my_bots() FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION identity.my_bots() TO authenticated;

NOTIFY pgrst, 'reload schema';
