-- A group bot is an ordinary gugu agent (GUYI-AI/gugu-dev#2745 rework). Every path 20261218130000_group_bots gave a bot
-- of its own goes back to the path every agent takes; what stays is the Telegram protocol: a token names the bot, a
-- file_id names a message, and Telegram's Update and Message shapes.
--   Seat:    identity.create_group_bot seats the bot with chat.add_group_agent, as any owner adds an agent: the
--            group_agent_states row, the "joined" notice, the approval queue of a group that asks for one. A bot joins
--            passive (Telegram's privacy mode): add_group_agent takes the listen mode, so chat.insert_group_member has
--            no bot branch. A bot holds seats in its group and in that group's topics, nowhere else, and is refused
--            loudly elsewhere: one rule, chat.bot_may_sit, which the seat trigger (chat.bot_seat_home_only) and
--            chat.group_add_denial both ask (so an add elsewhere never waits in an approval queue). The topic seat
--            the trigger dropped silently is taken as any agent's.
--   Wakes:   a bot's message wakes by the agent rules, and wakes a bot as it wakes any agent: the "bots do not wake bots"
--            condition in chat.record_message_agent_wakes goes.
--   Send:    sendMessage writes through chat.send_message_idempotent, the members' and agents' send, after the check the
--            members' INSERT policy makes: chat.message_insert_allowed, which that policy now calls too. The bot's own
--            membership check, its 20-a-minute count and its direct INSERT go.
--   Read:    getUpdates answers the rows identity.pull_agent_inbox_v2 hands any agent, the home group and its topics
--            together; a reply is chat.message_reply_preview_for, a file chat.file_resolve_as. chat_private.bot_api_message
--            and bot_api_message_brief go.
--   Manage:  a bot's creator may say where it runs (origin, at most 20 characters) and switch it off: while disabled
--            every Bot API call is refused (403) and switching it on again makes the same token work. What a bot
--            receives (its listen mode) is the group managers' to change, not its creator's. Members read a group's
--            bots with chat.group_bots, a creator their own with identity.my_bots.
--   Flood:   a bot keeps its own 收到什么: the "many agents → all passive" rule (chat.apply_agent_flood_rule,
--            chat.enforce_agent_flood_passive) neither counts bots toward its threshold nor turns them passive, so they
--            are never in an adjustment's changed list and its undo never touches them.
-- Rollback: ops/rollback-bots-as-agents.sql.
SET LOCAL lock_timeout = '5s';

-- ── Seats ───────────────────────────────────────────────────────────────────────────────────────────────────────────
-- Where a bot may hold a seat: its group and that group's topics, nowhere else. One rule, asked by the seat trigger
-- (chat.bot_seat_home_only, every seat) and by chat.group_add_denial (so an add to another group is refused before it
-- can wait in that group's approval queue for a seat it can never take).
CREATE FUNCTION chat.bot_may_sit(p_user_id text, p_chat_id text) RETURNS boolean
    LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT NOT identity.is_bot(p_user_id) OR EXISTS (
      SELECT 1 FROM identity.bot_tokens t
        LEFT JOIN chat.chats topic ON topic.id = p_chat_id AND topic.kind = 'topic'
       WHERE t.agent_user_id = p_user_id AND t.chat_id IN (p_chat_id, topic.source_chat_id))
$$;
REVOKE ALL ON FUNCTION chat.bot_may_sit(text, text) FROM PUBLIC, anon, authenticated, service_role;

DO $denial$
DECLARE
    def text := pg_get_functiondef('chat.group_add_denial(text,text,text,boolean,boolean)'::regprocedure);
    home constant text :=
           E'        IF NOT EXISTS (SELECT 1 FROM identity.bot_tokens t WHERE t.agent_user_id = p_user_id AND t.chat_id = p_chat_id) THEN\n';
BEGIN
    IF (length(def) - length(replace(def, home, ''))) / length(home) <> 1 THEN
        RAISE EXCEPTION 'Unexpected chat.group_add_denial definition';
    END IF;
    EXECUTE replace(def, home, E'        IF NOT chat.bot_may_sit(p_user_id, p_chat_id) THEN\n');
END $denial$;

-- chat.insert_group_member seats with the listen mode it is given, a bot's as anyone's.
DO $seat$
DECLARE
    def text := pg_get_functiondef('chat.insert_group_member(text,text,text,boolean)'::regprocedure);
    bot constant text := E'        VALUES (p_chat_id, p_user_id, ''member'', CASE WHEN identity.is_bot(p_user_id) THEN ''passive'' ELSE p_listen_mode END)\n';
BEGIN
    IF (length(def) - length(replace(def, bot, ''))) / length(bot) <> 1 THEN
        RAISE EXCEPTION 'Unexpected chat.insert_group_member definition';
    END IF;
    EXECUTE replace(def, bot, E'        VALUES (p_chat_id, p_user_id, ''member'', p_listen_mode)\n');
END $seat$;

-- An owner adds an agent in the listen mode it asks for; 'active' as before. A bot is added passive (identity.create_group_bot).
-- The signature gains a defaulted argument, so the five-argument function is replaced, not overloaded: every existing
-- call (four or five arguments, positional or named) resolves to this one.
DROP FUNCTION chat.add_group_agent(text, text, text, text, boolean);
CREATE FUNCTION chat.add_group_agent(p_chat_id text, p_agent_user_id text, p_message text, p_as_user_id text, p_as_task boolean DEFAULT false, p_listen_mode text DEFAULT 'active'::text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
    v_actor TEXT := chat.require_group_actor(p_as_user_id);
    v_denial TEXT;
    v_request TEXT;
    v_source TEXT;
    v_result JSONB;
BEGIN
    IF NOT EXISTS (SELECT 1 FROM identity.users WHERE id = p_agent_user_id AND type = 'agent'
                   AND owner_user_id = auth.uid()::text) THEN RAISE EXCEPTION 'agent_not_owned'; END IF;
    SELECT c.source_chat_id INTO v_source FROM chat.chats c WHERE c.id = p_chat_id AND c.kind = 'topic';
    IF v_source IS NOT NULL AND NOT chat.is_chat_member(v_source, p_agent_user_id) THEN
        -- The same normal admission, approval and capacity rules apply first.
        v_result := chat.add_group_agent(v_source, p_agent_user_id, p_message, v_actor, p_as_task, p_listen_mode);
        IF v_result->>'status' NOT IN ('joined','already_member') THEN RETURN v_result; END IF;
    END IF;
    PERFORM chat.lock_lines(ARRAY[p_chat_id]); -- @@@line-first: the line before the chats row (gugu-dev#2284)
    PERFORM 1 FROM chat.chats WHERE id = p_chat_id FOR UPDATE;
    v_denial := chat.group_add_denial(p_chat_id, p_agent_user_id, v_actor);
    IF v_denial = 'agent_join_requires_manager' THEN
        v_request := chat.queue_agent_join_request(p_chat_id, p_agent_user_id, v_actor, p_message);
        RETURN jsonb_build_object('status', 'pending_approval', 'request_id', v_request, 'chat_id', p_chat_id);
    END IF;
    IF v_denial IS NOT NULL THEN RAISE EXCEPTION '%', v_denial; END IF;
    IF chat.is_chat_member(p_chat_id, p_agent_user_id) THEN
        RETURN jsonb_build_object('status', 'already_member', 'chat_id', p_chat_id);
    END IF;
    PERFORM chat.insert_group_member(p_chat_id, p_agent_user_id, p_listen_mode, NOT p_as_task);
    RETURN jsonb_build_object('status', 'joined', 'chat_id', p_chat_id);
END;
$function$;
REVOKE ALL ON FUNCTION chat.add_group_agent(text, text, text, text, boolean, text) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION chat.add_group_agent(text, text, text, text, boolean, text) TO authenticated, service_role;

-- Where the bot runs, as its creator names it ("Muse"), and whether its creator has switched it off. On the token row:
-- a disabled bot keeps its token, so switching it on again needs nothing new from whoever runs it.
ALTER TABLE identity.bot_tokens
    ADD COLUMN origin text CHECK (char_length(origin) BETWEEN 1 AND 20),
    ADD COLUMN disabled_at timestamptz;

-- A member of a group creates a bot there and owns it; it is seated as the owner adds any agent (chat.add_group_agent:
-- its admission, approval queue and capacity, the group_agent_states row, the "joined" notice), passive. In a group whose
-- managers approve agents the bot waits in that queue like any agent and its token works from the seat on. A refusal is
-- add_group_agent's too, bot_limit_reached among them. p_origin is optional (identity.set_bot_origin); a call with only
-- the first two arguments works as before.
DROP FUNCTION identity.create_group_bot(text, text);
CREATE FUNCTION identity.create_group_bot(p_chat_id text, p_display_name text, p_origin text DEFAULT NULL)
    RETURNS TABLE(agent_user_id text, gugu_number integer, token text)
    LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
    v_owner text := (SELECT auth.uid()::text);
    v_name text := btrim(COALESCE(p_display_name, ''));
    v_bot text := gen_random_uuid()::text;
    v_token text;
    v_join jsonb;
BEGIN
    IF v_owner IS NULL THEN RAISE EXCEPTION 'not authenticated' USING ERRCODE = '42501'; END IF;
    IF v_name = '' OR char_length(v_name) > 64 THEN
        RAISE EXCEPTION 'a bot needs a name of 1 to 64 characters' USING ERRCODE = '22023';
    END IF;
    IF NOT EXISTS (SELECT 1 FROM chat.chats c WHERE c.id = p_chat_id AND c.kind = 'group') THEN
        RAISE EXCEPTION 'bots are created in a group' USING ERRCODE = '22023', HINT = 'not_a_group';
    END IF;
    INSERT INTO identity.users (id, type, display_name, owner_user_id, mycel_id)
    VALUES (v_bot, 'agent', v_name, v_owner, nextval('identity.mycel_id_seq'));
    v_token := identity.mint_bot_token(v_bot, p_chat_id);
    UPDATE identity.bot_tokens SET origin = identity.bot_origin(p_origin) WHERE bot_tokens.agent_user_id = v_bot;
    v_join := chat.add_group_agent(p_chat_id, v_bot, NULL, v_owner, false, 'passive');
    -- The same notice every new agent gives the installed extensions (20261217100000_principal_hooks).
    PERFORM hooks.agent_born(v_bot, p_chat_id);
    RETURN QUERY SELECT v_bot, u.gugu_number, v_token FROM identity.users u WHERE u.id = v_bot;
END;
$$;
REVOKE ALL ON FUNCTION identity.create_group_bot(text, text, text) FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION identity.create_group_bot(text, text, text) TO authenticated;

-- The creator's settings. Only the creator, of a bot that is not deleted; anyone else is refused as rotate_bot_token
-- refuses them.
CREATE FUNCTION identity.bot_origin(p_origin text) RETURNS text
    LANGUAGE plpgsql IMMUTABLE SET search_path = '' AS $$
DECLARE v text := NULLIF(btrim(COALESCE(p_origin, '')), '');
BEGIN
    IF char_length(v) > 20 THEN
        RAISE EXCEPTION 'where a bot runs is at most 20 characters' USING ERRCODE = '22023', HINT = 'origin_too_long';
    END IF;
    RETURN v;
END;
$$;
REVOKE ALL ON FUNCTION identity.bot_origin(text) FROM PUBLIC, anon, authenticated, service_role;

CREATE FUNCTION identity.require_own_bot(p_agent_user_id text) RETURNS void
    LANGUAGE plpgsql SET search_path = '' AS $$
BEGIN
    PERFORM 1 FROM identity.users u
      WHERE u.id = p_agent_user_id AND u.owner_user_id = (SELECT auth.uid()::text) AND u.removed_at IS NULL
        AND identity.is_bot(u.id)
      FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'not your bot' USING ERRCODE = '42501'; END IF;
END;
$$;
REVOKE ALL ON FUNCTION identity.require_own_bot(text) FROM PUBLIC, anon, authenticated, service_role;

CREATE FUNCTION identity.set_bot_origin(p_agent_user_id text, p_origin text) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
BEGIN
    PERFORM identity.require_own_bot(p_agent_user_id);
    UPDATE identity.bot_tokens SET origin = identity.bot_origin(p_origin) WHERE agent_user_id = p_agent_user_id;
END;
$$;
REVOKE ALL ON FUNCTION identity.set_bot_origin(text, text) FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION identity.set_bot_origin(text, text) TO authenticated;

CREATE FUNCTION identity.set_bot_disabled(p_agent_user_id text, p_disabled boolean) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
BEGIN
    IF p_disabled IS NULL THEN RAISE EXCEPTION 'p_disabled is required' USING ERRCODE = '22023'; END IF;
    PERFORM identity.require_own_bot(p_agent_user_id);
    UPDATE identity.bot_tokens SET disabled_at = CASE WHEN p_disabled THEN COALESCE(disabled_at, now()) END
     WHERE agent_user_id = p_agent_user_id;
END;
$$;
REVOKE ALL ON FUNCTION identity.set_bot_disabled(text, boolean) FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION identity.set_bot_disabled(text, boolean) TO authenticated;

-- A bot holds seats in its group and in that group's topics (seated as any agent is: created with one, or pulled in by
-- an @), nowhere else. Elsewhere, a private chat or another group, the seat is refused, loudly.
CREATE OR REPLACE FUNCTION chat.bot_seat_home_only() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
BEGIN
    IF chat.bot_may_sit(NEW.user_id, NEW.chat_id) THEN RETURN NEW; END IF;
    RAISE EXCEPTION 'bot_home_group_only' USING ERRCODE = '42501', HINT = 'bot_home_group_only';
END;
$$;
REVOKE ALL ON FUNCTION chat.bot_seat_home_only() FROM PUBLIC, anon, authenticated, service_role;

-- ── Wakes ───────────────────────────────────────────────────────────────────────────────────────────────────────────
-- A bot's message wakes by the agent rules, a bot as any agent.
DO $wakes$
DECLARE
    def text := pg_get_functiondef('chat.record_message_agent_wakes()'::regprocedure);
    bots constant text := '    WHERE c.id = NEW.chat_id AND NOT (identity.is_bot(NEW.sender_user_id) AND identity.is_bot(cm.user_id))'
        || E'\n      AND chat.message_wakes_agent(';
BEGIN
    IF (length(def) - length(replace(def, bots, ''))) / length(bots) <> 1 THEN
        RAISE EXCEPTION 'Unexpected chat.record_message_agent_wakes definition';
    END IF;
    EXECUTE replace(def, bots, '    WHERE c.id = NEW.chat_id AND chat.message_wakes_agent(');
END $wakes$;

-- ── Flood rule ──────────────────────────────────────────────────────────────────────────────────────────────────────
-- A bot's listen mode is what its group's managers chose: the flood rule counts, lists and turns passive agents that are
-- not bots. Each function has the agent join twice (the count and the changed list) and the agent test once (the UPDATE).
DO $flood$
DECLARE
    target regprocedure;
    def text;
    agents constant text := 'JOIN identity.users u ON u.id = cm.user_id AND u.type = ''agent''';
    agents_only constant text := 'JOIN identity.users u ON u.id = cm.user_id AND u.type = ''agent'' AND NOT identity.is_bot(u.id)';
    turned constant text := 'AND EXISTS (SELECT 1 FROM identity.users u WHERE u.id = cm.user_id AND u.type = ''agent'');';
    turned_only constant text := 'AND EXISTS (SELECT 1 FROM identity.users u WHERE u.id = cm.user_id AND u.type = ''agent'')'
        || E'\n      AND NOT identity.is_bot(cm.user_id);';
BEGIN
    FOREACH target IN ARRAY ARRAY['chat.apply_agent_flood_rule(text,text)'::regprocedure, 'chat.enforce_agent_flood_passive(text,text[])'::regprocedure] LOOP
        def := pg_get_functiondef(target);
        IF (length(def) - length(replace(def, agents, ''))) / length(agents) <> 2
           OR (length(def) - length(replace(def, turned, ''))) / length(turned) <> 1 THEN
            RAISE EXCEPTION 'Unexpected % definition', target;
        END IF;
        EXECUTE replace(replace(def, agents, agents_only), turned, turned_only);
    END LOOP;
END $flood$;

-- ── Send ────────────────────────────────────────────────────────────────────────────────────────────────────────────
-- Whether the caller (auth.uid()) may write a message as p_sender_user_id in p_chat_id to p_to_user_ids: the check of
-- the members' INSERT policy messages_insert_member, moved here unchanged so the policy and every SECURITY DEFINER
-- send that RLS does not reach (the Bot API's, which acts as its bot) make the same one. Written in SQL without SET, so
-- the planner inlines it into the policy as it read the expression before.
CREATE FUNCTION chat.message_insert_allowed(p_chat_id text, p_sender_user_id text, p_to_user_ids text[]) RETURNS boolean
    LANGUAGE sql STABLE AS $$
  SELECT (chat.can_act_as(p_sender_user_id, p_chat_id) OR chat.can_speak_in_topic(p_chat_id, p_sender_user_id))
     AND (p_to_user_ids IS NULL OR array_length(p_to_user_ids, 1) IS NULL
          OR ('*'::text = ANY (p_to_user_ids)
              AND EXISTS (SELECT 1 FROM chat.chats c WHERE c.id = p_chat_id AND c.kind = ANY (ARRAY['group'::text, 'topic'::text])))
          OR NOT EXISTS (SELECT 1 FROM unnest(p_to_user_ids) target(target_user_id)
                          WHERE target.target_user_id <> '*'::text
                            AND NOT chat.is_addressable_in(p_chat_id, target.target_user_id)
                            AND NOT chat_private.is_removed_agent_recipient(p_chat_id, target.target_user_id)))
$$;
REVOKE ALL ON FUNCTION chat.message_insert_allowed(text, text, text[]) FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION chat.message_insert_allowed(text, text, text[]) TO authenticated;

DO $policy$
DECLARE
    -- pg_get_expr of the WITH CHECK 20261109151500_removed_agent_mentions_refused left.
    previous constant text := $p$((chat.can_act_as(sender_user_id, chat_id) OR chat.can_speak_in_topic(chat_id, sender_user_id)) AND ((to_user_ids IS NULL) OR (array_length(to_user_ids, 1) IS NULL) OR (('*'::text = ANY (to_user_ids)) AND (EXISTS ( SELECT 1
   FROM chat.chats c
  WHERE ((c.id = messages.chat_id) AND (c.kind = ANY (ARRAY['group'::text, 'topic'::text])))))) OR (NOT (EXISTS ( SELECT 1
   FROM unnest(messages.to_user_ids) target(target_user_id)
  WHERE ((target.target_user_id <> '*'::text) AND (NOT chat.is_addressable_in(messages.chat_id, target.target_user_id)) AND (NOT chat_private.is_removed_agent_recipient(messages.chat_id, target.target_user_id))))))))$p$;
    installed text;
BEGIN
    SELECT pg_get_expr(p.polwithcheck, p.polrelid) INTO installed
      FROM pg_policy p WHERE p.polrelid = 'chat.messages'::regclass AND p.polname = 'messages_insert_member';
    IF installed IS DISTINCT FROM previous THEN RAISE EXCEPTION 'Unexpected messages_insert_member predecessor'; END IF;
    ALTER POLICY messages_insert_member ON chat.messages
        WITH CHECK (chat.message_insert_allowed(chat_id, sender_user_id, to_user_ids));
END $policy$;

-- ── Read ────────────────────────────────────────────────────────────────────────────────────────────────────────────
-- A person in the Bot API (https://core.telegram.org/bots/api#user) from an identity as identity.pull_agent_inbox_v2
-- names it (named_identities: type, display_name, gugu_number): id is the gugu number, or for an identity without one
-- (a private agent, a webhook) a stable number above 2^51, out of the range gugu numbers use and within Telegram's
-- 52 bits, as chat_private.bot_api_user_id gives it.
CREATE FUNCTION chat_private.bot_api_person(p_id text, p_type text, p_name text, p_gugu_number integer) RETURNS jsonb
    LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT jsonb_build_object(
      'id', COALESCE(p_gugu_number::bigint, 2251799813685248 + ('x' || substr(md5(p_id), 1, 12))::bit(48)::bigint),
      'type', p_type, 'name', COALESCE(p_name, ''), 'is_bot', p_type IS DISTINCT FROM 'human' AND (p_type IS NULL OR identity.is_bot(p_id)))
$$;
REVOKE ALL ON FUNCTION chat_private.bot_api_person(text, text, text, integer) FROM PUBLIC, anon, authenticated, service_role;

-- One row of identity.pull_agent_inbox_v2 (to_jsonb), as bot-api shapes it into a Telegram Message. Every name, the
-- reply preview and the recipients are the row's own, as any agent reads them; what is added is Telegram's:
-- update_id (the message's ingest_seq), message_id (its seq in its chat), the chat's public id, and a topic's
-- message_thread_id. A webhook's message has no sender: from is the webhook, by the name the row shows.
-- A file is the message's as any member reads it (chat.file_resolve_as {message_id}); file_id is the message, and
-- file_unique_id the content's sha256, as getFile answers. A file not ready yet (an upload still pending) has no
-- content hash and no bytes to give: the message comes as its text, without a document.
CREATE FUNCTION chat_private.bot_api_message(p_row jsonb, p_bot text) RETURNS jsonb
    LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
DECLARE
    v_names jsonb := COALESCE(p_row->'named_identities', '{}');
    v_reply chat.messages%ROWTYPE;
    v_file jsonb;
    v_sender text := p_row->>'sender_user_id';
BEGIN
    IF p_row->>'reply_to_message_id' IS NOT NULL THEN
        SELECT * INTO v_reply FROM chat.messages m WHERE m.id = p_row->>'reply_to_message_id';
    END IF;
    IF p_row->>'file_item_id' IS NOT NULL OR p_row->>'file_blob_id' IS NOT NULL THEN
        v_file := chat.file_resolve_as(jsonb_build_object('message_id', p_row->>'id'), p_bot);
        IF v_file->>'status' IS DISTINCT FROM 'ready' OR v_file->>'sha256' IS NULL THEN v_file := NULL; END IF;
    END IF;
    RETURN jsonb_build_object(
        'update_id', (SELECT m.ingest_seq FROM chat.messages m WHERE m.id = p_row->>'id'),
        'message_id', (p_row->>'seq')::bigint,
        'date', floor(extract(epoch FROM (p_row->>'created_at')::timestamptz))::bigint,
        'chat', jsonb_build_object('id', (p_row->>'chat_public_id')::integer, 'kind', p_row->>'chat_kind', 'title', p_row->>'chat_name'),
        'message_thread_id', CASE WHEN p_row->>'chat_kind' = 'topic' THEN (p_row->>'chat_public_id')::integer END,
        'from', chat_private.bot_api_person(COALESCE(v_sender, 'webhook:' || (p_row->>'via_webhook')),
                    CASE WHEN v_sender IS NOT NULL THEN p_row->>'sender_type' END, p_row->>'sender_display_name',
                    (p_row->>'sender_gugu_number')::integer),
        'content', p_row->>'content', 'content_type', p_row->>'content_type',
        'mentions', COALESCE((SELECT jsonb_agg(chat_private.bot_api_person(t.id, v_names->t.id->>'type',
                                  v_names->t.id->>'display_name', (v_names->t.id->>'gugu_number')::integer) ORDER BY t.ord)
                                FROM jsonb_array_elements_text(CASE WHEN jsonb_typeof(p_row->'to_user_ids') = 'array' THEN p_row->'to_user_ids' ELSE '[]' END)
                                     WITH ORDINALITY t(id, ord)
                               WHERE t.id <> '*' AND v_names ? t.id), '[]'),
        'reply_to', CASE WHEN v_reply.id IS NOT NULL THEN jsonb_build_object(
            'message_id', v_reply.seq, 'date', floor(extract(epoch FROM v_reply.created_at))::bigint,
            'chat', jsonb_build_object('id', (p_row->>'chat_public_id')::integer, 'kind', p_row->>'chat_kind', 'title', p_row->>'chat_name'),
            'from', chat_private.bot_api_person(p_row->>'reply_to_sender_user_id', v_names->(p_row->>'reply_to_sender_user_id')->>'type',
                        v_names->(p_row->>'reply_to_sender_user_id')->>'display_name',
                        (v_names->(p_row->>'reply_to_sender_user_id')->>'gugu_number')::integer),
            'content', COALESCE(p_row->>'reply_to_content', ''), 'content_type', 'text') END,
        'file', CASE WHEN v_file IS NOT NULL THEN jsonb_build_object(
            'file_id', p_row->>'id', 'file_unique_id', v_file->>'sha256', 'file_size', (v_file->>'size_bytes')::bigint,
            'mime_type', v_file->>'content_type', 'file_name', v_file->>'file_name') END);
END;
$$;
REVOKE ALL ON FUNCTION chat_private.bot_api_message(jsonb, text) FROM PUBLIC, anon, authenticated, service_role;
DROP FUNCTION chat_private.bot_api_message(text);
DROP FUNCTION chat_private.bot_api_message_brief(text);

-- sendMessage (https://core.telegram.org/bots/api#sendmessage) into the bot's group or one of its topics: chat_id is
-- the chat as getUpdates names it (a topic by its own id), or the group's with message_thread_id naming the topic.
-- The message goes through chat.send_message_idempotent, as a member's or agent's, after the members' INSERT check
-- (chat.message_insert_allowed). Its recipients, as an agent's to_user_ids:
--   to_user_ids given (Telegram user ids, as the bot reads them) — exactly those; [] informs without waking anyone.
--     Given, it wins over the mentions.
--   otherwise the members its text names, as bot-api reads them from the text and its entities: mention_ids (from
--     text_mention) and mention_names (@name, a member's display name or gugu number).
-- An id or name that matches no member, or a name that matches more than one, is refused: a message never wakes
-- someone by a guess. A message naming no one this way is sent with to_user_ids NULL, as an agent's without the
-- argument: a reply to someone else's message is addressed to them; anything still undirected is refused by the write
-- (20261220120000, chat_private.message_is_directed, HINT recipients_required), which this answers 400 with the
-- write's own text, the one an agent's tool call reads. The rule and its text live only in that write.
CREATE OR REPLACE FUNCTION chat_private.bot_api_send_message(p_bot text, p_args jsonb) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
    v_chat chat.chats%ROWTYPE;
    v_text text := p_args->>'text';
    v_reply text;
    v_to text[];
    v_name text;
    v_found text[];
    v_sent chat.messages_view;
    v_id text := gen_random_uuid()::text;
    v_hint text;
    v_error text;
    v_explicit boolean;
    v_ids jsonb;
    v_names jsonb;
BEGIN
    IF COALESCE(p_args->>'chat_id', '') !~ '^[0-9]{1,9}$' OR COALESCE(p_args->>'message_thread_id', '') !~ '^([0-9]{1,9})?$' THEN
        RETURN chat_private.bot_api_error(400, 'Bad Request: chat not found');
    END IF;
    SELECT * INTO v_chat FROM chat.chats c
     WHERE c.public_id = (p_args->>'chat_id')::integer AND c.status = 'active' AND c.kind IN ('group', 'topic');
    IF NOT FOUND THEN RETURN chat_private.bot_api_error(400, 'Bad Request: chat not found'); END IF;
    IF COALESCE(p_args->>'message_thread_id', '') NOT IN ('', p_args->>'chat_id') THEN
        SELECT * INTO v_chat FROM chat.chats t
         WHERE t.public_id = (p_args->>'message_thread_id')::integer AND t.status = 'active' AND t.kind = 'topic'
           AND t.source_chat_id = v_chat.id;
        IF NOT FOUND THEN RETURN chat_private.bot_api_error(400, 'Bad Request: message thread not found'); END IF;
    END IF;
    IF v_text IS NULL OR btrim(v_text) = '' THEN
        RETURN chat_private.bot_api_error(400, 'Bad Request: message text is empty');
    END IF;
    IF char_length(v_text) > 4096 THEN RETURN chat_private.bot_api_error(400, 'Bad Request: message is too long'); END IF;
    IF COALESCE(p_args->>'reply_to_message_id', '') <> '' THEN
        IF p_args->>'reply_to_message_id' !~ '^[0-9]{1,18}$' THEN
            RETURN chat_private.bot_api_error(400, 'Bad Request: message to be replied not found');
        END IF;
        SELECT m.id INTO v_reply FROM chat.messages m
         WHERE m.chat_id = v_chat.id AND m.seq = (p_args->>'reply_to_message_id')::bigint AND m.deleted_at IS NULL;
        IF NOT FOUND THEN RETURN chat_private.bot_api_error(400, 'Bad Request: message to be replied not found'); END IF;
    END IF;

    -- Whom it names, among the chat's members (a topic's, and its group's: an @ seats a member in a topic): the
    -- explicit to_user_ids, else the mentions.
    v_explicit := COALESCE(jsonb_typeof(p_args->'to_user_ids'), 'null') <> 'null';
    v_ids := CASE WHEN v_explicit THEN p_args->'to_user_ids' ELSE COALESCE(p_args->'mention_ids', '[]') END;
    v_names := CASE WHEN v_explicit THEN '[]'::jsonb ELSE COALESCE(p_args->'mention_names', '[]') END;
    IF v_explicit AND jsonb_typeof(v_ids) <> 'array' THEN
        RETURN chat_private.bot_api_error(400, 'Bad Request: invalid to_user_ids');
    END IF;
    IF jsonb_typeof(v_ids) <> 'array' OR jsonb_typeof(v_names) <> 'array' THEN
        RETURN chat_private.bot_api_error(400, 'Bad Request: invalid mentions');
    END IF;
    FOR v_name IN SELECT DISTINCT x FROM jsonb_array_elements_text(v_ids) x LOOP
        SELECT array_agg(DISTINCT u.id) INTO v_found FROM chat.active_members cm JOIN identity.users u ON u.id = cm.user_id
         WHERE cm.chat_id IN (v_chat.id, v_chat.source_chat_id) AND chat_private.bot_api_user_id(u.id)::text = v_name;
        IF cardinality(v_found) IS DISTINCT FROM 1 THEN
            RETURN chat_private.bot_api_error(400, 'Bad Request: user ' || v_name || ' is not a member of the chat');
        END IF;
        v_to := array_append(v_to, v_found[1]);
    END LOOP;
    FOR v_name IN SELECT DISTINCT x FROM jsonb_array_elements_text(v_names) x LOOP
        SELECT array_agg(DISTINCT u.id) INTO v_found FROM chat.active_members cm JOIN identity.users u ON u.id = cm.user_id
         WHERE cm.chat_id IN (v_chat.id, v_chat.source_chat_id) AND (u.display_name = v_name OR u.gugu_number::text = v_name);
        IF v_found IS NULL THEN
            RETURN chat_private.bot_api_error(400, 'Bad Request: @' || v_name || ' is not a member of the chat');
        END IF;
        IF cardinality(v_found) > 1 THEN
            RETURN chat_private.bot_api_error(400, 'Bad Request: @' || v_name || ' names ' || cardinality(v_found)
                || ' members; mention one with a text_mention entity');
        END IF;
        v_to := array_append(v_to, v_found[1]);
    END LOOP;
    -- Each member once, in the order named; the bot itself is not a recipient.
    SELECT array_agg(x ORDER BY first) INTO v_to
      FROM (SELECT x, min(ord) AS first FROM unnest(v_to) WITH ORDINALITY u(x, ord) WHERE x <> p_bot GROUP BY x) named;
    IF v_explicit THEN v_to := COALESCE(v_to, '{}'); END IF;

    IF NOT chat.message_insert_allowed(v_chat.id, p_bot, v_to) THEN
        RETURN chat_private.bot_api_error(403, 'Forbidden: bot is not a member of the chat');
    END IF;
    BEGIN
        SELECT * INTO v_sent FROM chat.send_message_idempotent(v_id, v_chat.id, p_bot, v_to, v_text, 'text', v_reply,
                                                               NULL, false, false);
    EXCEPTION WHEN invalid_parameter_value THEN
        -- The write's refusal of an agent's unaddressed non-reply message (HINT recipients_required) is the bot's 400,
        -- with the server's own text, as an agent's tool call reads it. Any other 22023 is not a bot's mistake.
        GET STACKED DIAGNOSTICS v_hint = PG_EXCEPTION_HINT, v_error = MESSAGE_TEXT;
        IF v_hint IS DISTINCT FROM 'recipients_required' THEN RAISE; END IF;
        RETURN chat_private.bot_api_error(400, v_error);
    END;
    -- The sent row (chat.messages_view, as the sender reads it: its reply preview among it) in the shape of a pulled one.
    RETURN jsonb_build_object('ok', true, 'result', chat_private.bot_api_message(
        to_jsonb(v_sent) || jsonb_build_object('chat_public_id', v_chat.public_id, 'chat_kind', v_chat.kind,
            'chat_name', v_chat.name, 'sender_type', 'agent',
            'sender_gugu_number', (SELECT u.gugu_number FROM identity.users u WHERE u.id = p_bot),
            'sender_display_name', v_sent.sender_name,
            'named_identities', (SELECT jsonb_object_agg(u.id, jsonb_build_object('type', u.type, 'display_name', u.display_name,
                                                                                  'gugu_number', u.gugu_number))
                                   FROM identity.users u WHERE u.id = ANY (v_to || v_sent.reply_to_sender_user_id))),
        p_bot));
END;
$$;
REVOKE ALL ON FUNCTION chat_private.bot_api_send_message(text, jsonb) FROM PUBLIC, anon, authenticated, service_role;

-- The chats a bot reads, as any agent: its seats in its home group and in that group's topics.
CREATE FUNCTION chat_private.bot_api_chats(p_bot text, p_home text) RETURNS SETOF text
    LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT c.id FROM chat.active_members cm JOIN chat.chats c ON c.id = cm.chat_id
   WHERE cm.user_id = p_bot AND p_home IS NOT NULL AND (c.id = p_home OR (c.kind = 'topic' AND c.source_chat_id = p_home))
$$;
REVOKE ALL ON FUNCTION chat_private.bot_api_chats(text, text) FROM PUBLIC, anon, authenticated, service_role;

-- getUpdates (https://core.telegram.org/bots/api#getupdates), short polling only: the edge function answers
-- timeout > 0 at once, as timeout = 0. The updates are the rows identity.pull_agent_inbox_v2 hands any agent, from
-- each chat the bot reads (chat_private.bot_api_chats), in ingest order; update_id is the message's ingest_seq.
-- Messages older than 24 hours are not returned (https://core.telegram.org/bots/api#getting-updates). Polls come
-- at most every 30 seconds (product decision); sooner is 429 with the seconds left. The offset is confirmed first,
-- on every call, a paced one too: Telegram confirms what offset names whenever it is sent. A confirmation marks read
-- exactly the messages returned last time whose update_id is below the offset (the read receipt a host writes for
-- what it took), never one that committed late with a smaller update_id and was never returned.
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

-- deleteWebhook with drop_pending_updates (https://core.telegram.org/bots/api#deletewebhook): every update waiting
-- for the bot is dropped. A bot has no webhook to delete; what it waits for is its unread wakes, so each chat it
-- reads has each unread wake marked read, as a host marks what it took, and the last poll's list is cleared.
CREATE FUNCTION chat_private.bot_api_drop_pending(p_bot text, p_home text) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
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
$$;
REVOKE ALL ON FUNCTION chat_private.bot_api_drop_pending(text, text) FROM PUBLIC, anon, authenticated, service_role;

-- getFile and the bytes: whether the bot may read the file is chat.file_resolve_as's, as for any agent; the check that
-- the message woke the bot goes (it read the file through a rule no agent has).
CREATE OR REPLACE FUNCTION chat_private.bot_api_file(p_bot text, p_args jsonb, p_storage boolean) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
    v_message text := p_args->>'file_id';
    v_file jsonb;
BEGIN
    IF v_message IS NULL THEN RETURN chat_private.bot_api_error(400, 'Bad Request: invalid file_id'); END IF;
    -- A file_id is the message, and the file is the message's as any member reads it: one reference,
    -- {message_id}, resolved by chat.file_resolve_as (the bytes the message pins, or its folder file), which also
    -- decides whether the bot may read it, as it decides for any agent.
    IF p_storage THEN
        -- The bytes go out as any member's download does: one transfer the download budget counts, made ready here
        -- as the bot; bot-api signs it as the attachments function does (signTransferDownload). 'oss' is a logical
        -- bucket, the attachments store, never a Storage bucket of that name.
        v_file := chat.file_transfer_download_as(jsonb_build_object('message_id', v_message), p_bot, gen_random_uuid());
        -- Not 'ready' is 404 whatever the status: a bot has no way to ask a device to upload ('pending') or to read a
        -- live document's text, and a gone, denied or expired copy has no bytes for it. A budget or transfer refusal
        -- is raised with the member's HINT, which bot-api answers as attachments does (refusalFromDb).
        IF v_file->>'status' IS DISTINCT FROM 'ready' THEN RETURN chat_private.bot_api_error(404, 'Not Found'); END IF;
        -- Raised, so the transfer just reserved is rolled back with the call: an oversized file costs no budget.
        IF (v_file->>'size_bytes')::bigint > 20 * 1024 * 1024 THEN
            RAISE EXCEPTION 'A bot downloads files of at most 20 MB' USING HINT = 'file_transfer_too_large', DETAIL = (20 * 1024 * 1024)::text;
        END IF;
        RETURN jsonb_build_object('ok', true, 'result', v_file);
    END IF;
    v_file := chat.file_resolve_as(jsonb_build_object('message_id', v_message), p_bot);
    IF v_file->>'status' IS DISTINCT FROM 'ready' THEN RETURN chat_private.bot_api_error(400, 'Bad Request: invalid file_id'); END IF;
    IF (v_file->>'size_bytes')::bigint > 20 * 1024 * 1024 THEN
        RETURN chat_private.bot_api_error(400, 'Bad Request: file is too big');
    END IF;
    -- file_unique_id is the content's: the same file for every bot, over time, as Telegram's is.
    RETURN jsonb_build_object('ok', true, 'result', jsonb_build_object('file_id', v_message,
        'file_unique_id', v_file->>'sha256', 'file_size', (v_file->>'size_bytes')::bigint,
        'file_path', v_message || '/' || COALESCE(v_file->>'file_name', 'file')));
END;
$$;
REVOKE ALL ON FUNCTION chat_private.bot_api_file(text, jsonb, boolean) FROM PUBLIC, anon, authenticated, service_role;

CREATE FUNCTION chat_private.bot_api_delete_webhook(p_bot text, p_home text, p_args jsonb) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
BEGIN
    IF lower(COALESCE(p_args->>'drop_pending_updates', 'false')) NOT IN ('false', '0', 'true', '1') THEN
        RETURN chat_private.bot_api_error(400, 'Bad Request: drop_pending_updates must be a Boolean');
    END IF;
    IF lower(p_args->>'drop_pending_updates') IN ('true', '1') THEN PERFORM chat_private.bot_api_drop_pending(p_bot, p_home); END IF;
    RETURN jsonb_build_object('ok', true, 'result', true, 'description', 'Webhook is already deleted');
END;
$$;
REVOKE ALL ON FUNCTION chat_private.bot_api_delete_webhook(text, text, jsonb) FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION chat.bot_api_call(p_token text, p_method text, p_args jsonb DEFAULT '{}'::jsonb) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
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
        WHEN 'getfile' THEN chat_private.bot_api_file(v_bot, COALESCE(p_args, '{}'::jsonb), false)
        WHEN '_file' THEN chat_private.bot_api_file(v_bot, COALESCE(p_args, '{}'::jsonb), true)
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
$$;
REVOKE ALL ON FUNCTION chat.bot_api_call(text, text, jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION chat.bot_api_call(text, text, jsonb) TO service_role;

-- ── What a bot receives ─────────────────────────────────────────────────────────────────────────────────────────────
-- A bot's listen mode is the group's to set: its owner and admins (chat.management_authority), not the member who
-- created it. Any other agent keeps the rule of 20261103212300_agent_self_listen_mode: its owner, itself, a manager.
-- Redefined from that release's text; the only change is the owner branch's NOT identity.is_bot.
CREATE OR REPLACE FUNCTION chat.set_agent_listen_mode_as(p_chat_id TEXT, p_agent_user_id TEXT, p_mode TEXT, p_as_user_id TEXT)
RETURNS JSONB LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE v_actor TEXT := chat.require_group_actor(p_as_user_id);
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM identity.users a JOIN identity.users h ON h.id = a.owner_user_id
        WHERE a.id = p_agent_user_id AND a.type = 'agent' AND h.type = 'human'
          AND ((h.id = v_actor AND NOT identity.is_bot(a.id)) OR (a.id = v_actor AND EXISTS (
              SELECT 1 FROM chat.active_members member
              JOIN chat.chats current_group ON current_group.id = member.chat_id
              WHERE member.chat_id = p_chat_id AND member.user_id = v_actor
                AND current_group.kind = 'group' AND current_group.status <> 'archived'
          )) OR EXISTS (
              SELECT 1 FROM chat.management_authority(p_chat_id, v_actor) authority
              JOIN chat.chats c ON c.id = p_chat_id
              WHERE authority.source_kind = 'group' AND authority.can_manage AND c.status <> 'archived'
          ))
    ) THEN
        RAISE EXCEPTION 'agent_owner_or_group_manager_required' USING ERRCODE = '42501';
    END IF;
    IF p_mode IS NULL OR p_mode NOT IN ('active', 'passive') THEN RAISE EXCEPTION 'invalid_listen_mode'; END IF;
    UPDATE chat.chat_members SET listen_mode = p_mode WHERE chat_id = p_chat_id AND user_id = p_agent_user_id;
    IF NOT FOUND THEN RAISE EXCEPTION 'group_member_not_found'; END IF;
    RETURN jsonb_build_object('chat_id', p_chat_id, 'user_id', p_agent_user_id, 'listen_mode', p_mode);
END;
$$;
REVOKE ALL ON FUNCTION chat.set_agent_listen_mode_as(TEXT, TEXT, TEXT, TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION chat.set_agent_listen_mode_as(TEXT, TEXT, TEXT, TEXT) TO authenticated;

-- ── Read for clients ────────────────────────────────────────────────────────────────────────────────────────────────
-- The tokens and the polls stay closed to clients; what a member may know about a group's bots comes from here. A
-- caller who cannot read the group is refused by the one read rule (chat_private.require_readable, GCR01
-- chat_not_readable, 20261220150000), never answered an empty list. A bot removed from the group is listed unseated: it can only come back here. One
-- waiting in the approval queue of a group whose managers approve agents is unseated and pending.
CREATE FUNCTION chat.group_bots(p_chat_id text)
    RETURNS TABLE(agent_user_id text, display_name text, avatar text, bio text, gugu_number integer, owner_user_id text,
                  seated boolean, listen_mode text, last_polled_at timestamptz, origin text, disabled boolean, pending boolean)
    LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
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
$$;
REVOKE ALL ON FUNCTION chat.group_bots(text) FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION chat.group_bots(text) TO authenticated;

-- The caller's own bots, wherever they sit: which group each was created in, and when it last polled.
CREATE FUNCTION identity.my_bots()
    RETURNS TABLE(agent_user_id text, home_chat_id text, seated boolean, last_polled_at timestamptz, origin text,
                  disabled boolean)
    LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT u.id, t.chat_id, chat.is_chat_member(t.chat_id, u.id), p.polled_at, t.origin, t.disabled_at IS NOT NULL
    FROM identity.bot_tokens t
    JOIN identity.users u ON u.id = t.agent_user_id AND u.removed_at IS NULL AND u.owner_user_id = (SELECT auth.uid()::text)
    LEFT JOIN chat.bot_polls p ON p.agent_user_id = u.id
   ORDER BY u.created_at, u.id
$$;
REVOKE ALL ON FUNCTION identity.my_bots() FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION identity.my_bots() TO authenticated;

NOTIFY pgrst, 'reload schema';
