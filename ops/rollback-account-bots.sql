-- Rollback of 20270101003100_account_bots.sql: every function the release changed or dropped as the database had it before,
-- and the ones it added dropped. The old rule is one group per bot, so it refuses to run while a bot has no group or
-- holds a seat outside the group it was created in: delete or remove those first, by their owner's choice. Roll released
-- clients' account pages back first: they call identity.create_bot and identity.my_bots_v2.
-- Deleting a bot keeps its row: a deleted bot that was in no group loses its token row here, and a bot's waiting request
-- to enter a group other than its own is rejected.
BEGIN;
SET LOCAL lock_timeout = '5s';
SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('gugu:foundation-install:v1', 0));
DO $order$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM gugu_install.releases WHERE version = '20270101003100_account_bots')
       OR EXISTS (SELECT 1 FROM gugu_install.releases WHERE version <> 'foundation-v1' AND version > '20270101003100_account_bots') THEN
        RAISE EXCEPTION '20270101003100_account_bots rollback requires its release and no later release';
    END IF;
    IF EXISTS (SELECT 1 FROM identity.bot_tokens t JOIN identity.users u ON u.id = t.agent_user_id AND u.removed_at IS NULL
                WHERE t.chat_id IS NULL) OR EXISTS (
        SELECT 1 FROM identity.bot_tokens t
          JOIN identity.users u ON u.id = t.agent_user_id AND u.removed_at IS NULL
          JOIN chat.active_members m ON m.user_id = t.agent_user_id
          JOIN chat.chats c ON c.id = m.chat_id
         WHERE COALESCE(c.source_chat_id, c.id) <> t.chat_id) THEN
        RAISE EXCEPTION 'A bot has no group or sits outside its group';
    END IF;
END $order$;

DELETE FROM identity.bot_tokens WHERE chat_id IS NULL;
UPDATE chat.group_join_requests r SET status = 'rejected', updated_at = now()
  FROM identity.bot_tokens t
 WHERE r.requester_user_id = t.agent_user_id AND r.status = 'pending' AND r.chat_id <> t.chat_id;
SET CONSTRAINTS ALL IMMEDIATE;

DROP FUNCTION identity.create_bot(text, text);
ALTER TABLE identity.bot_tokens ALTER COLUMN chat_id SET NOT NULL;
ALTER TABLE identity.bot_tokens
    DROP CONSTRAINT bot_tokens_chat_id_fkey,
    ADD CONSTRAINT bot_tokens_chat_id_fkey FOREIGN KEY (chat_id) REFERENCES chat.chats(id) ON DELETE CASCADE;

CREATE OR REPLACE FUNCTION chat.bot_may_sit(p_user_id text, p_chat_id text)
 RETURNS boolean
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
  SELECT NOT identity.is_bot(p_user_id) OR EXISTS (
      SELECT 1 FROM identity.bot_tokens t
        LEFT JOIN chat.chats topic ON topic.id = p_chat_id AND topic.kind = 'topic'
       WHERE t.agent_user_id = p_user_id AND t.chat_id IN (p_chat_id, topic.source_chat_id))
$function$
;
REVOKE ALL ON FUNCTION chat.bot_may_sit(text,text) FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION chat_private.bot_api_chats(p_bot text, p_home text)
 RETURNS SETOF text
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
  SELECT c.id FROM chat.active_members cm JOIN chat.chats c ON c.id = cm.chat_id
   WHERE cm.user_id = p_bot AND p_home IS NOT NULL AND (c.id = p_home OR (c.kind = 'topic' AND c.source_chat_id = p_home))
$function$
;
REVOKE ALL ON FUNCTION chat_private.bot_api_chats(text,text) FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION chat_private.bot_api_get_me(p_bot text, p_home text)
 RETURNS jsonb
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
  SELECT jsonb_build_object('ok', true, 'result', jsonb_build_object(
      'id', u.gugu_number, 'is_bot', true, 'first_name', u.display_name,
      'can_join_groups', false,
      'can_read_all_group_messages', COALESCE((SELECT m.listen_mode = 'active' FROM chat.active_members m
                                                WHERE m.chat_id = p_home AND m.user_id = p_bot), false),
      'supports_inline_queries', false))
    FROM identity.users u WHERE u.id = p_bot
$function$
;
REVOKE ALL ON FUNCTION chat_private.bot_api_get_me(text,text) FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION chat_private.bot_api_get_updates(p_bot text, p_home text, p_args jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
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
$function$
;
REVOKE ALL ON FUNCTION chat_private.bot_api_get_updates(text,text,jsonb) FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION chat_private.bot_api_drop_pending(p_bot text, p_home text)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
    v_wake record;
BEGIN
    -- One by one in seq order: a read position stops below a wake still unread (mark_read_on_deliver's gap rule).
    FOR v_wake IN SELECT m.chat_id, m.id FROM chat.message_agent_wakes w
                    JOIN chat.messages m ON m.id = w.message_id
                    JOIN chat.chat_members cm ON cm.chat_id = m.chat_id AND cm.user_id = p_bot
                   WHERE w.agent_user_id = p_bot AND m.seq > cm.last_read_seq
                     AND m.chat_id IN (SELECT chat_private.bot_api_chats(p_bot, p_home))
                   ORDER BY m.chat_id, m.seq LOOP
        PERFORM identity.mark_read_on_deliver(v_wake.chat_id, v_wake.id, p_bot);
    END LOOP;
    UPDATE chat.bot_polls p SET returned = '{}' WHERE p.agent_user_id = p_bot;
END;
$function$
;
REVOKE ALL ON FUNCTION chat_private.bot_api_drop_pending(text,text) FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION chat_private.bot_api_delete_webhook(p_bot text, p_home text, p_args jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
BEGIN
    IF lower(COALESCE(p_args->>'drop_pending_updates', 'false')) NOT IN ('false', '0', 'true', '1') THEN
        RETURN chat_private.bot_api_error(400, 'Bad Request: drop_pending_updates must be a Boolean');
    END IF;
    IF lower(p_args->>'drop_pending_updates') IN ('true', '1') THEN PERFORM chat_private.bot_api_drop_pending(p_bot, p_home); END IF;
    RETURN jsonb_build_object('ok', true, 'result', true, 'description', 'Webhook is already deleted');
END;
$function$
;
REVOKE ALL ON FUNCTION chat_private.bot_api_delete_webhook(text,text,jsonb) FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION chat.bot_api_call(p_token text, p_method text, p_args jsonb DEFAULT '{}'::jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
    v_bot text;
    v_home text;
    v_disabled boolean;
    v_result jsonb;
    claims text := current_setting('request.jwt.claims', true);
    sub text := current_setting('request.jwt.claim.sub', true);
BEGIN
    SELECT t.agent_user_id, t.chat_id, t.disabled_at IS NOT NULL INTO v_bot, v_home, v_disabled
      FROM identity.bot_tokens t
      JOIN identity.users u ON u.id = t.agent_user_id AND u.removed_at IS NULL
     WHERE t.token_hash = encode(extensions.digest(COALESCE(p_token, ''), 'sha256'), 'hex');
    IF v_bot IS NULL THEN RETURN chat_private.bot_api_error(401, 'Unauthorized'); END IF;
    -- Switched off by its creator: nothing is read or sent; what waits for it stays until it is switched on (or expires).
    IF v_disabled THEN RETURN chat_private.bot_api_error(403, 'Forbidden: the bot is disabled by its creator'); END IF;
    -- Its home group, while it has a seat there; removed, it reads nothing (getUpdates answers []).
    IF NOT EXISTS (SELECT 1 FROM chat.active_members m WHERE m.chat_id = v_home AND m.user_id = v_bot) THEN v_home := NULL; END IF;

    PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', v_bot, 'role', 'authenticated')::text, true);
    PERFORM set_config('request.jwt.claim.sub', v_bot, true);
    v_result := CASE lower(COALESCE(p_method, ''))
        WHEN 'getme' THEN chat_private.bot_api_get_me(v_bot, v_home)
        WHEN 'getupdates' THEN chat_private.bot_api_get_updates(v_bot, v_home, COALESCE(p_args, '{}'::jsonb))
        WHEN 'sendmessage' THEN chat_private.bot_api_send_message(v_bot, COALESCE(p_args, '{}'::jsonb))
        WHEN 'senddocument' THEN chat_private.bot_api_send_document(v_bot, COALESCE(p_args, '{}'::jsonb))
        -- Whom a document is stored for, asked by bot-api before it reads the file (not reachable as a method).
        WHEN '_upload' THEN chat_private.bot_api_upload(v_bot)
        -- Before the bytes of a document are stored (the address alone) and registered (all of it); after a refusal, let go.
        WHEN '_address' THEN chat_private.bot_api_checked(chat_private.bot_api_addressing(v_bot, COALESCE(p_args, '{}'::jsonb)))
        WHEN '_check' THEN chat_private.bot_api_checked(chat_private.bot_api_document_check(v_bot, COALESCE(p_args, '{}'::jsonb)))
        WHEN '_release' THEN chat_private.bot_api_upload_release(v_bot, p_args->>'staging_key')
        -- A file is read as a member reads it (bot-api files.ts): the bot the token is, then the member's calls as it.
        WHEN '_bot' THEN jsonb_build_object('ok', true, 'result', jsonb_build_object('user_id', v_bot))
        WHEN '_file_call' THEN chat_private.bot_api_file_call(v_bot, COALESCE(p_args, '{}'::jsonb))
        -- No webhook can be set (no setWebhook), so there is none to delete; Telegram answers this call the same way.
        -- Libraries call it before they poll; with drop_pending_updates the waiting updates are dropped first.
        WHEN 'deletewebhook' THEN chat_private.bot_api_delete_webhook(v_bot, v_home, COALESCE(p_args, '{}'::jsonb))
        ELSE chat_private.bot_api_error(404, 'Not Found')
    END;
    PERFORM set_config('request.jwt.claims', COALESCE(claims, ''), true), set_config('request.jwt.claim.sub', COALESCE(sub, ''), true);
    RETURN v_result;
EXCEPTION WHEN OTHERS THEN
    PERFORM set_config('request.jwt.claims', COALESCE(claims, ''), true), set_config('request.jwt.claim.sub', COALESCE(sub, ''), true);
    RAISE;
END;
$function$
;
REVOKE ALL ON FUNCTION chat.bot_api_call(text,text,jsonb) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION chat.bot_api_call(text,text,jsonb) TO service_role;

CREATE OR REPLACE FUNCTION identity.create_group_bot_v2(p_chat_id text, p_display_name text, p_origin text DEFAULT NULL::text, p_confirmed boolean DEFAULT false)
 RETURNS TABLE(agent_user_id text, gugu_number integer, token text)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
    v_owner text := (SELECT auth.uid()::text);
    v_name text := btrim(COALESCE(p_display_name, ''));
    v_bot text := gen_random_uuid()::text;
    v_token text;
BEGIN
    IF v_owner IS NULL THEN RAISE EXCEPTION 'not authenticated' USING ERRCODE = '42501'; END IF;
    IF v_name = '' OR char_length(v_name) > 64 THEN
        RAISE EXCEPTION 'a bot needs a name of 1 to 64 characters' USING ERRCODE = '22023';
    END IF;
    IF NOT EXISTS (SELECT 1 FROM chat.chats c WHERE c.id = p_chat_id AND c.kind = 'group') THEN
        RAISE EXCEPTION 'bots are created in a group' USING ERRCODE = '22023', HINT = 'not_a_group';
    END IF;
    IF chat.is_chat_member(p_chat_id, v_owner) THEN -- anyone else is refused by add_group_agent_v2 below
        PERFORM chat.lock_lines(ARRAY[p_chat_id]); -- @@@line-first: the line before the rows of its owner that a new agent writes
    END IF;
    INSERT INTO identity.users (id, type, display_name, owner_user_id, mycel_id)
    VALUES (v_bot, 'agent', v_name, v_owner, nextval('identity.mycel_id_seq'));
    v_token := identity.mint_bot_token(v_bot, p_chat_id);
    UPDATE identity.bot_tokens SET origin = identity.bot_origin(p_origin) WHERE bot_tokens.agent_user_id = v_bot;
    PERFORM chat.add_group_agent_v2(p_chat_id, v_bot, NULL, v_owner, p_confirmed => p_confirmed);
    -- The same notice every new agent gives the installed extensions (20261217100000_principal_hooks).
    PERFORM hooks.agent_born(v_bot, p_chat_id);
    RETURN QUERY SELECT v_bot, u.gugu_number, v_token FROM identity.users u WHERE u.id = v_bot;
END;
$function$
;
REVOKE ALL ON FUNCTION identity.create_group_bot_v2(text,text,text,boolean) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION identity.create_group_bot_v2(text,text,text,boolean) TO authenticated;

CREATE OR REPLACE FUNCTION chat.group_bots(p_chat_id text)
 RETURNS TABLE(agent_user_id text, display_name text, avatar text, bio text, gugu_number integer, owner_user_id text, seated boolean, listen_mode text, last_polled_at timestamp with time zone, origin text, disabled boolean, pending boolean)
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
BEGIN
    PERFORM chat_private.require_readable(p_chat_id, (SELECT auth.uid()::text));
    RETURN QUERY
    SELECT u.id, u.display_name, u.avatar, u.bio, u.gugu_number, u.owner_user_id, m.user_id IS NOT NULL, m.listen_mode, p.polled_at,
           t.origin, t.disabled_at IS NOT NULL,
           EXISTS (SELECT 1 FROM chat.group_join_requests r
                    WHERE r.chat_id = t.chat_id AND r.requester_user_id = u.id AND r.status = 'pending')
      FROM identity.bot_tokens t
      JOIN identity.users u ON u.id = t.agent_user_id AND u.removed_at IS NULL
      LEFT JOIN chat.active_members m ON m.chat_id = t.chat_id AND m.user_id = u.id
      LEFT JOIN chat.bot_polls p ON p.agent_user_id = u.id
     WHERE t.chat_id = p_chat_id
     ORDER BY u.created_at, u.id;
END;
$function$
;
REVOKE ALL ON FUNCTION chat.group_bots(text) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION chat.group_bots(text) TO authenticated;

CREATE OR REPLACE FUNCTION identity.my_bots()
 RETURNS TABLE(agent_user_id text, home_chat_id text, seated boolean, last_polled_at timestamp with time zone, origin text, disabled boolean)
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
  SELECT u.id, t.chat_id, chat.is_chat_member(t.chat_id, u.id), p.polled_at, t.origin, t.disabled_at IS NOT NULL
    FROM identity.bot_tokens t
    JOIN identity.users u ON u.id = t.agent_user_id AND u.removed_at IS NULL AND u.owner_user_id = (SELECT auth.uid()::text)
    LEFT JOIN chat.bot_polls p ON p.agent_user_id = u.id
   ORDER BY u.created_at, u.id
$function$
;
REVOKE ALL ON FUNCTION identity.my_bots() FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION identity.my_bots() TO authenticated;

CREATE OR REPLACE FUNCTION chat.bot_api_pending(p_bot_number bigint) RETURNS boolean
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

DROP FUNCTION identity.my_bots_v2();
DROP FUNCTION chat_private.new_bot(text, text, text);
DROP FUNCTION chat_private.bot_api_get_updates(text, jsonb);
DROP FUNCTION chat_private.bot_api_delete_webhook(text, jsonb);
DROP FUNCTION chat_private.bot_api_drop_pending(text);
DROP FUNCTION chat_private.bot_api_get_me(text);
DROP FUNCTION chat_private.bot_api_chats(text);
DELETE FROM identity.rate_functions WHERE function IN ('identity.create_bot', 'identity.my_bots_v2');

DELETE FROM gugu_install.releases WHERE version = '20270101003100_account_bots';
NOTIFY pgrst, 'reload schema';
COMMIT;
