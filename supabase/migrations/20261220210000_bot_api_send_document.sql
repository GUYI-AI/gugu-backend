-- sendDocument for group bots (https://core.telegram.org/bots/api#senddocument): a bot sends a file as an agent sends
-- one, a folder file in the chat's 附件 and the message that names it, written in one transaction (chat.attachment_commit).
--   Upload:    bot-api streams the file to the store as an upload of the bot's creator, written as the bot: the desktop
--              client's shape for an agent's file (its owner uploads, the agent sends). chat_private.bot_api_upload says
--              whom ('_upload': the creator's account, the bot, the cap) before bot-api reads a byte; the permit is
--              reserved through chat.attachments_call_for, which now admits the staged upload
--              (chat.file_managed_upload_as) beside the direct one, so the bytes count against the creator's quota.
--   Cap:       chat_private.bot_api_document_max_bytes, the installation's file_max_bytes and never over 50 MB; bot-api
--              enforces it while reading, and bot_api_send_document checks the registered size again.
--   file_id:   a file the bot received is sent again by reference (chat.attachment_share), only when the bot reads it
--              (chat.file_resolve_as, the test getFile makes): another group's file, a whisper not to the bot or an
--              unknown id is refused, and nothing is written.
--   Address:   chat_private.bot_api_addressing holds sendMessage's rule for the chat, its topic, the reply and the
--              recipients; sendMessage and sendDocument both ask it. bot-api asks it before it stores a byte ('_address',
--              with the address fields sent before the document) and again, with the whole request, before it registers
--              the stored bytes ('_check', chat_private.bot_api_document_check: the address, the caption, and whether the
--              write would refuse the message as unaddressed); the write still makes its own checks.
--   Recipients: a message's final recipients, and the refusal of an agent's unaddressed message, are one function now,
--              chat_private.addressed_recipients: the write's trigger (chat.apply_default_recipients) is a call to it, and
--              bot_api_document_check asks it the same question for the row the write would make.
--   Release:   a document refused after its bytes were stored is let go at once ('_release',
--              chat_private.bot_api_upload_release): bot-api removes the staging object, and the permit's hold is
--              settled (chat.file_managed_upload_closed) or its registration dropped, so neither bytes nor quota stay.
--   Receive:   chat_private.bot_api_message adds `caption`, the caption alone (chat.attachment_caption_of), for bot-api's
--              Message.caption; before, bot-api put the whole attachment envelope there.
-- No comments are bound to these messages: attachment_commit is called without annotations and attachment_share binds none.
-- Rollback: ops/rollback-bot-api-send-document.sql.
SET LOCAL lock_timeout = '5s';

-- ── Upload ──────────────────────────────────────────────────────────────────────────────────────────────────────────
-- The staged upload a bot's document takes, admitted for an account as the direct one is.
DO $call_for$
DECLARE
    def text := pg_get_functiondef('chat.attachments_call_for(uuid,text,jsonb)'::regprocedure);
    anchor constant text := $a$    ELSE
        RAISE EXCEPTION 'Only a new file''s upload and place can be made for an account' USING HINT='file_transfer_denied';
$a$;
BEGIN
    IF (length(def) - length(replace(def, anchor, ''))) / length(anchor) <> 1 THEN
        RAISE EXCEPTION 'Unexpected chat.attachments_call_for definition';
    END IF;
    EXECUTE replace(def, anchor, $b$    WHEN 'file_managed_upload_as' THEN
        r:=chat.file_managed_upload_as((p_args->>'p_id')::uuid,p_args->>'p_chat',p_args->>'p_as',(p_args->>'p_bytes')::bigint,
            p_args->>'p_content_type');
$b$ || anchor);
END $call_for$;
REVOKE ALL ON FUNCTION chat.attachments_call_for(uuid,text,jsonb) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION chat.attachments_call_for(uuid,text,jsonb) TO service_role;

-- The most a bot's document may be: the installation's file_max_bytes, and never over 50 MB.
CREATE FUNCTION chat_private.bot_api_document_max_bytes() RETURNS bigint
    LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT LEAST(chat.file_transfer_parameter(chat.file_transfer_settings(), 'file_max_bytes'), 52428800)
$$;
REVOKE ALL ON FUNCTION chat_private.bot_api_document_max_bytes() FROM PUBLIC, anon, authenticated, service_role;

-- '_upload': whom a bot's document is stored for (its creator's account, written as the bot) and the cap, before bot-api
-- reads the body. A creator who is gone or banned stores nothing (as chat.attachments_call_for refuses them).
CREATE FUNCTION chat_private.bot_api_upload(p_bot text) RETURNS jsonb
    LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
DECLARE
    v_owner text;
BEGIN
    SELECT o.id INTO v_owner FROM identity.users b
      JOIN identity.users o ON o.id = b.owner_user_id AND o.removed_at IS NULL
      JOIN auth.users a ON a.id::text = o.id AND a.deleted_at IS NULL AND (a.banned_until IS NULL OR a.banned_until <= now())
     WHERE b.id = p_bot;
    IF v_owner IS NULL THEN RETURN chat_private.bot_api_error(403, 'Forbidden: this bot''s creator can no longer store files'); END IF;
    RETURN jsonb_build_object('ok', true, 'result', jsonb_build_object('account', v_owner, 'as_user_id', p_bot,
        'max_bytes', chat_private.bot_api_document_max_bytes()));
END;
$$;
REVOKE ALL ON FUNCTION chat_private.bot_api_upload(text) FROM PUBLIC, anon, authenticated, service_role;

-- ── Address ─────────────────────────────────────────────────────────────────────────────────────────────────────────
-- Where a bot's message goes and whom it names, for sendMessage and sendDocument alike: chat_id is the chat as
-- getUpdates names it (a topic by its own id), or the group's with message_thread_id naming the topic; the reply is
-- reply_to_message_id (bot-api reads it from reply_parameters) in that chat. Its recipients, as an agent's to_user_ids:
--   to_user_ids given (Telegram user ids, as the bot reads them) — exactly those; [] informs without waking anyone.
--     Given, it wins over the mentions.
--   otherwise the members its text names, as bot-api reads them from the text and its entities: mention_ids (from
--     text_mention) and mention_names (@name, a member's display name or gugu number).
-- An id or name that matches no member, or a name that matches more than one, is refused: a message never wakes
-- someone by a guess. A message naming no one this way has to_user_ids NULL, as an agent's without the argument: a
-- reply to someone else's message is addressed to them; anything still undirected is refused by the write
-- (20261220120000, chat_private.message_is_directed, HINT recipients_required), which each method answers 400 with the
-- write's own text. Last, the members' INSERT check (chat.message_insert_allowed). The answer is a Bot API error, or
-- {ok, chat_id, reply_to_message_id, to_user_ids}.
CREATE FUNCTION chat_private.bot_api_addressing(p_bot text, p_args jsonb) RETURNS jsonb
    LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
DECLARE
    v_chat chat.chats%ROWTYPE;
    v_reply text;
    v_to text[];
    v_name text;
    v_found text[];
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
    RETURN jsonb_build_object('ok', true, 'chat_id', v_chat.id, 'reply_to_message_id', v_reply, 'to_user_ids', to_jsonb(v_to));
END;
$$;
REVOKE ALL ON FUNCTION chat_private.bot_api_addressing(text, jsonb) FROM PUBLIC, anon, authenticated, service_role;

-- A message a bot just sent (chat.messages_view, as the sender reads it: its reply preview among it), in the shape of
-- a pulled one, as chat_private.bot_api_message makes a Telegram Message of it.
CREATE FUNCTION chat_private.bot_api_sent(p_bot text, p_chat_id text, p_sent chat.messages_view, p_to text[]) RETURNS jsonb
    LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT jsonb_build_object('ok', true, 'result', chat_private.bot_api_message(
      to_jsonb(p_sent) || jsonb_build_object('chat_public_id', c.public_id, 'chat_kind', c.kind,
          'chat_name', c.name, 'sender_type', 'agent',
          'sender_gugu_number', (SELECT u.gugu_number FROM identity.users u WHERE u.id = p_bot),
          'sender_display_name', p_sent.sender_name,
          'named_identities', (SELECT jsonb_object_agg(u.id, jsonb_build_object('type', u.type, 'display_name', u.display_name,
                                                                                'gugu_number', u.gugu_number))
                                 FROM identity.users u WHERE u.id = ANY (p_to || p_sent.reply_to_sender_user_id))),
      p_bot))
    FROM chat.chats c WHERE c.id = p_chat_id
$$;
REVOKE ALL ON FUNCTION chat_private.bot_api_sent(text, text, chat.messages_view, text[]) FROM PUBLIC, anon, authenticated, service_role;

-- sendMessage: the address (chat_private.bot_api_addressing), then the text, written through
-- chat.send_message_idempotent as a member's or agent's message.
CREATE OR REPLACE FUNCTION chat_private.bot_api_send_message(p_bot text, p_args jsonb) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
    v_address jsonb := chat_private.bot_api_addressing(p_bot, p_args);
    v_text text := p_args->>'text';
    v_to text[];
    v_sent chat.messages_view;
    v_id text := gen_random_uuid()::text;
    v_hint text;
    v_error text;
BEGIN
    IF NOT (v_address->>'ok')::boolean THEN RETURN v_address; END IF;
    IF v_text IS NULL OR btrim(v_text) = '' THEN
        RETURN chat_private.bot_api_error(400, 'Bad Request: message text is empty');
    END IF;
    IF char_length(v_text) > 4096 THEN RETURN chat_private.bot_api_error(400, 'Bad Request: message is too long'); END IF;
    v_to := CASE WHEN jsonb_typeof(v_address->'to_user_ids') = 'array'
                 THEN ARRAY(SELECT jsonb_array_elements_text(v_address->'to_user_ids')) END;
    BEGIN
        SELECT * INTO v_sent FROM chat.send_message_idempotent(v_id, v_address->>'chat_id', p_bot, v_to, v_text, 'text',
                                                               v_address->>'reply_to_message_id', NULL, false, false);
    EXCEPTION WHEN invalid_parameter_value THEN
        -- The write's refusal of an agent's unaddressed non-reply message (HINT recipients_required) is the bot's 400,
        -- with the server's own text, as an agent's tool call reads it. Any other 22023 is not a bot's mistake.
        GET STACKED DIAGNOSTICS v_hint = PG_EXCEPTION_HINT, v_error = MESSAGE_TEXT;
        IF v_hint IS DISTINCT FROM 'recipients_required' THEN RAISE; END IF;
        RETURN chat_private.bot_api_error(400, v_error);
    END;
    RETURN chat_private.bot_api_sent(p_bot, v_address->>'chat_id', v_sent, v_to);
END;
$$;
REVOKE ALL ON FUNCTION chat_private.bot_api_send_message(text, jsonb) FROM PUBLIC, anon, authenticated, service_role;

-- ── Recipients ──────────────────────────────────────────────────────────────────────────────────────────────────────
-- @@@addressed - the recipients a message is written with, and the one refusal of an unaddressed one. Not addressed
-- (to_user_ids NULL, not a whisper): its default recipients (chat_private.default_recipients: a reply's, a file comment's).
-- An agent's group or topic row that could wake anyone (chat_private.message_never_wakes) and is still not directed
-- (chat_private.message_is_directed, as the wake rule asks it) is refused, HINT recipients_required. The body of
-- chat.apply_default_recipients (20261220120000) moved here unchanged; the trigger now only calls it, and
-- chat_private.bot_api_document_check asks it before a bot's document is registered, so the two cannot differ.
CREATE FUNCTION chat_private.addressed_recipients(p_chat text, p_sender text, p_to text[], p_reply text,
    p_annotations jsonb, p_is_whisper boolean, p_content_type text, p_client_message_id text) RETURNS text[]
    LANGUAGE plpgsql STABLE SET search_path = '' AS $$
DECLARE
    v_to text[] := p_to;
BEGIN
    IF NOT p_is_whisper AND p_to IS NULL THEN
        v_to := chat_private.default_recipients(p_chat, p_sender, p_reply, chat_private.annotation_file_items(p_annotations));
        IF NOT chat_private.message_never_wakes(p_content_type, p_reply, p_client_message_id)
           AND EXISTS (SELECT 1 FROM identity.users u WHERE u.id = p_sender AND u.type = 'agent')
           AND EXISTS (SELECT 1 FROM chat.chats c WHERE c.id = p_chat AND c.kind IN ('group', 'topic')
             AND NOT chat_private.message_is_directed(c.kind, p_sender, v_to, chat.message_reply_routing_target(p_reply))) THEN
            RAISE EXCEPTION 'Name the members you need a response from in to_user_ids; to just inform without waking anyone, pass [].'
                USING ERRCODE = '22023', HINT = 'recipients_required';
        END IF;
    END IF;
    RETURN v_to;
END;
$$;
REVOKE ALL ON FUNCTION chat_private.addressed_recipients(text, text, text[], text, jsonb, boolean, text, text)
    FROM PUBLIC, anon, authenticated, service_role;

-- The trigger, the body 20261220120000 gave it (md5 below) replaced by the call; grants as that release left them (none).
DO $recipients$
DECLARE
    target constant regprocedure := 'chat.apply_default_recipients()'::regprocedure;
    def text := pg_get_functiondef(target);
    old constant text := $old$BEGIN
  IF NOT NEW.is_whisper AND NEW.to_user_ids IS NULL THEN
    NEW.to_user_ids := chat_private.default_recipients(NEW.chat_id, NEW.sender_user_id, NEW.reply_to_message_id,
      chat_private.annotation_file_items(NEW.annotations));
    IF NOT chat_private.message_never_wakes(NEW.content_type, NEW.reply_to_message_id, NEW.client_message_id)
       AND EXISTS (SELECT 1 FROM identity.users u WHERE u.id = NEW.sender_user_id AND u.type = 'agent')
       AND EXISTS (SELECT 1 FROM chat.chats c WHERE c.id = NEW.chat_id AND c.kind IN ('group', 'topic')
         AND NOT chat_private.message_is_directed(c.kind, NEW.sender_user_id, NEW.to_user_ids,
           chat.message_reply_routing_target(NEW.reply_to_message_id))) THEN
      RAISE EXCEPTION 'Name the members you need a response from in to_user_ids; to just inform without waking anyone, pass [].'
        USING ERRCODE = '22023', HINT = 'recipients_required';
    END IF;
  END IF;
  RETURN NEW;
END;$old$;
    new constant text := $new$BEGIN
  NEW.to_user_ids := chat_private.addressed_recipients(NEW.chat_id, NEW.sender_user_id, NEW.to_user_ids,
    NEW.reply_to_message_id, NEW.annotations, NEW.is_whisper, NEW.content_type, NEW.client_message_id);
  RETURN NEW;
END;$new$;
BEGIN
    IF md5(def) <> 'd6c1d41b5635ddf17617246cadad170f' THEN
        RAISE EXCEPTION 'chat.apply_default_recipients is not the body this release replaces';
    END IF;
    IF (length(def) - length(replace(def, old, ''))) / length(old) <> 1 THEN
        RAISE EXCEPTION 'Unexpected chat.apply_default_recipients definition';
    END IF;
    EXECUTE replace(def, old, new);
END $recipients$;
REVOKE ALL ON FUNCTION chat.apply_default_recipients() FROM PUBLIC, anon, authenticated, service_role;

-- ── Check ───────────────────────────────────────────────────────────────────────────────────────────────────────────
-- What a document must pass before its bytes are registered: the address (chat_private.bot_api_addressing), a caption of
-- at most 1024 characters, and the recipients the write would give it (chat_private.addressed_recipients, for the row
-- chat.attachment_commit writes: content_type 'attachment', no annotations, not a whisper), whose refusal is the write's
-- own sentence. The write keeps its own check. The answer is the address, or the Bot API error.
CREATE FUNCTION chat_private.bot_api_document_check(p_bot text, p_args jsonb) RETURNS jsonb
    LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
DECLARE
    v_address jsonb := chat_private.bot_api_addressing(p_bot, p_args);
    v_to text[];
    v_hint text;
    v_error text;
BEGIN
    IF NOT (v_address->>'ok')::boolean THEN RETURN v_address; END IF;
    IF char_length(NULLIF(p_args->>'caption', '')) > 1024 THEN
        RETURN chat_private.bot_api_error(400, 'Bad Request: message caption is too long');
    END IF;
    v_to := CASE WHEN jsonb_typeof(v_address->'to_user_ids') = 'array'
                 THEN ARRAY(SELECT jsonb_array_elements_text(v_address->'to_user_ids')) END;
    BEGIN
        PERFORM chat_private.addressed_recipients(v_address->>'chat_id', p_bot, v_to, v_address->>'reply_to_message_id',
            NULL, false, 'attachment', NULL);
    EXCEPTION WHEN invalid_parameter_value THEN
        GET STACKED DIAGNOSTICS v_hint = PG_EXCEPTION_HINT, v_error = MESSAGE_TEXT;
        IF v_hint IS DISTINCT FROM 'recipients_required' THEN RAISE; END IF;
        RETURN chat_private.bot_api_error(400, v_error);
    END;
    RETURN v_address;
END;
$$;
REVOKE ALL ON FUNCTION chat_private.bot_api_document_check(text, jsonb) FROM PUBLIC, anon, authenticated, service_role;

-- A check's answer as bot-api reads it: ok, or the Bot API error (the address's internal ids stay here).
CREATE FUNCTION chat_private.bot_api_checked(p_answer jsonb) RETURNS jsonb
    LANGUAGE sql IMMUTABLE SET search_path = '' AS $$
    SELECT CASE WHEN (p_answer->>'ok')::boolean THEN jsonb_build_object('ok', true, 'result', true) ELSE p_answer END;
$$;
REVOKE ALL ON FUNCTION chat_private.bot_api_checked(jsonb) FROM PUBLIC, anon, authenticated, service_role;

-- ── Release ─────────────────────────────────────────────────────────────────────────────────────────────────────────
-- A refused document's upload, let go at once (bot-api has removed its staging object first): a registration not yet
-- placed is dropped (as chat.file_blob_sweep drops it at expiry; an unreferenced blob is then the blob collector's), and
-- a hold still counting is settled (chat.file_managed_upload_closed, which records that the staging copy is gone). Only
-- an upload of this bot's creator; one already sent is never touched. Repeating it changes nothing.
CREATE FUNCTION chat_private.bot_api_upload_release(p_bot text, p_key text) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
    v_owner text;
    v_dropped integer;
    v_settled boolean := false;
BEGIN
    SELECT b.owner_user_id INTO v_owner FROM identity.users b WHERE b.id = p_bot;
    IF v_owner IS NULL OR split_part(COALESCE(p_key, ''), '/', 1) <> 'staging' OR split_part(p_key, '/', 2) <> v_owner THEN
        RETURN chat_private.bot_api_error(400, 'Bad Request: no such upload');
    END IF;
    DELETE FROM chat.file_blob_uploads u
     WHERE u.staging_key = p_key AND u.uploader = v_owner AND u.message_id IS NULL AND u.item_id IS NULL;
    GET DIAGNOSTICS v_dropped = ROW_COUNT;
    IF EXISTS (SELECT 1 FROM chat.file_transfer_uploads t JOIN chat.file_transfer_reservations r ON r.id = t.reservation_id
                WHERE t.staging_key = p_key AND t.account_id = v_owner AND r.state IN ('reserved', 'issued')) THEN
        PERFORM chat.file_managed_upload_closed(p_key, 'bot-api: document refused, staging object removed');
        v_settled := true;
    END IF;
    RETURN jsonb_build_object('ok', true, 'result', jsonb_build_object('dropped', v_dropped > 0, 'settled', v_settled));
END;
$$;
REVOKE ALL ON FUNCTION chat_private.bot_api_upload_release(text, text) FROM PUBLIC, anon, authenticated, service_role;

-- ── Send ────────────────────────────────────────────────────────────────────────────────────────────────────────────
-- sendDocument: what chat_private.bot_api_document_check passes (the address as sendMessage's, a caption of at most 1024
-- characters, an addressed message), and the document, one of:
--   file_id      a file the bot reads (chat.file_resolve_as {message_id}, as getFile asks), sent again by reference
--                (chat.attachment_share, as the bot): in its own group or topic the same folder file. A file with no
--                folder file (a whisper's) cannot be sent again.
--   staging_key  the upload bot-api just made for the bot's creator ('_upload'), at most the cap: placed in 附件 and sent
--                in one transaction (chat.attachment_commit) with the claims of the creator, whose upload it is and who
--                acts as the bot, as the desktop client commits an agent's file for its owner. bot-api alone passes it.
CREATE FUNCTION chat_private.bot_api_send_document(p_bot text, p_args jsonb) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
    v_address jsonb;
    v_caption text := NULLIF(p_args->>'caption', '');
    v_file_id text := NULLIF(p_args->>'file_id', '');
    v_key text := NULLIF(p_args->>'staging_key', '');
    v_to text[];
    v_item uuid;
    v_size bigint;
    v_cap bigint;
    v_owner text;
    v_sent chat.messages_view;
    v_id text := gen_random_uuid()::text;
    v_hint text;
    v_error text;
BEGIN
    IF (v_file_id IS NULL) = (v_key IS NULL) THEN
        RETURN chat_private.bot_api_error(400, 'Bad Request: there is no document in the request');
    END IF;
    v_address := chat_private.bot_api_document_check(p_bot, p_args);
    IF NOT (v_address->>'ok')::boolean THEN RETURN v_address; END IF;
    v_to := CASE WHEN jsonb_typeof(v_address->'to_user_ids') = 'array'
                 THEN ARRAY(SELECT jsonb_array_elements_text(v_address->'to_user_ids')) END;
    IF v_file_id IS NOT NULL THEN
        IF v_file_id !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
           OR chat.file_resolve_as(jsonb_build_object('message_id', v_file_id), p_bot)->>'status' IS DISTINCT FROM 'ready' THEN
            RETURN chat_private.bot_api_error(400, 'Bad Request: wrong file identifier: the bot cannot read file ' || v_file_id);
        END IF;
        SELECT m.file_item_id INTO v_item FROM chat.messages m WHERE m.id = v_file_id;
        IF v_item IS NULL THEN
            RETURN chat_private.bot_api_error(400, 'Bad Request: this file cannot be sent again; download it and upload it');
        END IF;
    ELSE
        v_cap := chat_private.bot_api_document_max_bytes();
        SELECT b.size_bytes INTO v_size FROM chat.file_blob_uploads u JOIN chat.file_blobs b ON b.id = u.blob_id
         WHERE u.staging_key = v_key;
        IF v_size > v_cap THEN
            RETURN chat_private.bot_api_error(413, 'Request Entity Too Large: a document is at most '
                || CASE WHEN v_cap < 1048576 THEN v_cap || ' bytes'
                        ELSE trim_scale(round(v_cap / 1048576.0, 1)) || ' MB (' || v_cap || ' bytes)' END)
                || jsonb_build_object('limit_bytes', v_cap);
        END IF;
        SELECT b.owner_user_id INTO v_owner FROM identity.users b WHERE b.id = p_bot;
    END IF;
    BEGIN
        IF v_file_id IS NOT NULL THEN
            SELECT * INTO v_sent FROM chat.attachment_share(v_item, v_id, v_address->>'chat_id', p_bot, v_to,
                v_address->>'reply_to_message_id', NULL, false, NULL, v_caption);
        ELSE
            -- The creator's claims for the commit only; the block's end (or its error) gives the bot's back.
            PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', v_owner, 'role', 'authenticated')::text, true),
                    set_config('request.jwt.claim.sub', v_owner, true);
            SELECT * INTO v_sent FROM chat.attachment_commit(v_key, v_id, v_address->>'chat_id', p_bot,
                COALESCE(NULLIF(btrim(p_args->>'file_name'), ''), 'document'), v_to, v_address->>'reply_to_message_id',
                NULL, false, false, NULL, v_caption);
            PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', p_bot, 'role', 'authenticated')::text, true),
                    set_config('request.jwt.claim.sub', p_bot, true);
        END IF;
    EXCEPTION WHEN invalid_parameter_value THEN
        -- As sendMessage: an unaddressed non-reply file is the bot's 400 with the write's own text.
        GET STACKED DIAGNOSTICS v_hint = PG_EXCEPTION_HINT, v_error = MESSAGE_TEXT;
        IF v_hint IS DISTINCT FROM 'recipients_required' THEN RAISE; END IF;
        RETURN chat_private.bot_api_error(400, v_error);
    END;
    RETURN chat_private.bot_api_sent(p_bot, v_address->>'chat_id', v_sent, v_to);
END;
$$;
REVOKE ALL ON FUNCTION chat_private.bot_api_send_document(text, jsonb) FROM PUBLIC, anon, authenticated, service_role;

-- ── Receive ─────────────────────────────────────────────────────────────────────────────────────────────────────────
-- A file message's caption alone, for Message.caption: the text after the envelope's "\n[Caption]\n", or none.
DO $message$
DECLARE
    def text := pg_get_functiondef('chat_private.bot_api_message(jsonb,text)'::regprocedure);
    anchor constant text := E'        ''content'', p_row->>''content'', ''content_type'', p_row->>''content_type'',\n';
BEGIN
    IF (length(def) - length(replace(def, anchor, ''))) / length(anchor) <> 1 THEN
        RAISE EXCEPTION 'Unexpected chat_private.bot_api_message definition';
    END IF;
    EXECUTE replace(def, anchor, anchor
        || E'        ''caption'', CASE WHEN v_file IS NOT NULL THEN NULLIF(substr(chat.attachment_caption_of(p_row->>''content''), 12), '''') END,\n');
END $message$;
REVOKE ALL ON FUNCTION chat_private.bot_api_message(jsonb, text) FROM PUBLIC, anon, authenticated, service_role;

-- ── Entry ───────────────────────────────────────────────────────────────────────────────────────────────────────────
DO $call$
DECLARE
    def text := pg_get_functiondef('chat.bot_api_call(text,text,jsonb)'::regprocedure);
    anchor constant text := E'        WHEN ''getfile'' THEN';
BEGIN
    IF (length(def) - length(replace(def, anchor, ''))) / length(anchor) <> 1 THEN
        RAISE EXCEPTION 'Unexpected chat.bot_api_call definition';
    END IF;
    EXECUTE replace(def, anchor,
        E'        WHEN ''senddocument'' THEN chat_private.bot_api_send_document(v_bot, COALESCE(p_args, ''{}''::jsonb))\n'
        || E'        -- Whom a document is stored for, asked by bot-api before it reads the file (not reachable as a method).\n'
        || E'        WHEN ''_upload'' THEN chat_private.bot_api_upload(v_bot)\n'
        || E'        -- Before the bytes of a document are stored (the address alone) and registered (all of it); after a refusal, let go.\n'
        || E'        WHEN ''_address'' THEN chat_private.bot_api_checked(chat_private.bot_api_addressing(v_bot, COALESCE(p_args, ''{}''::jsonb)))\n'
        || E'        WHEN ''_check'' THEN chat_private.bot_api_checked(chat_private.bot_api_document_check(v_bot, COALESCE(p_args, ''{}''::jsonb)))\n'
        || E'        WHEN ''_release'' THEN chat_private.bot_api_upload_release(v_bot, p_args->>''staging_key'')\n' || anchor);
END $call$;
REVOKE ALL ON FUNCTION chat.bot_api_call(text, text, jsonb) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION chat.bot_api_call(text, text, jsonb) TO service_role;

NOTIFY pgrst, 'reload schema';
