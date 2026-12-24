-- Rollback of 20261220210000_bot_api_send_document.sql to the state dev had with 20261220200000_attachment_message_keeps_bound_annotations installed (dev ae5bb8af):
-- the five functions the release changed, as that database had them (pg_get_functiondef) with their grants restated
-- from their ACL (chat.attachments_call_for, chat_private.bot_api_send_message, chat_private.bot_api_message,
-- chat.bot_api_call, chat.apply_default_recipients), and the nine it added dropped. Roll the bot-api edge function back with it: the function this
-- release ships calls sendDocument and '_upload', '_address', '_check' and '_release', which the restored chat.bot_api_call answers 404.
-- Documents bots already sent stay: they are ordinary file messages and folder files.
BEGIN;
SET LOCAL lock_timeout = '5s';
SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('gugu:foundation-install:v1', 0));
DO $order$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM gugu_install.releases WHERE version = '20261220210000_bot_api_send_document')
       OR EXISTS (SELECT 1 FROM gugu_install.releases WHERE version <> 'foundation-v1' AND version > '20261220210000_bot_api_send_document') THEN
        RAISE EXCEPTION '20261220210000_bot_api_send_document rollback requires its release and no later release';
    END IF;
END $order$;

CREATE OR REPLACE FUNCTION chat.attachments_call_for(p_account uuid, p_fn text, p_args jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE claims text:=current_setting('request.jwt.claims',true); sub text:=current_setting('request.jwt.claim.sub',true); r jsonb;
BEGIN
    -- The account as attachments_principal admits it: present, not deleted, not banned.
    IF NOT EXISTS(SELECT 1 FROM auth.users u WHERE u.id=p_account AND u.deleted_at IS NULL
        AND (u.banned_until IS NULL OR u.banned_until<=now())) THEN
        RAISE EXCEPTION 'The account cannot write files' USING HINT='file_transfer_denied';
    END IF;
    PERFORM set_config('request.jwt.claims',jsonb_build_object('sub',p_account,'role','authenticated')::text,true);
    PERFORM set_config('request.jwt.claim.sub',p_account::text,true);
    CASE p_fn
    WHEN 'file_managed_upload_prepare' THEN
        r:=chat.file_managed_upload_prepare(p_args->>'p_chat',p_args->>'p_as',(p_args->>'p_bytes')::bigint,p_args->>'p_content_type');
    WHEN 'file_managed_upload_direct_as' THEN
        r:=chat.file_managed_upload_direct_as((p_args->>'p_id')::uuid,p_args->>'p_chat',p_args->>'p_as',(p_args->>'p_bytes')::bigint,
            p_args->>'p_content_type',p_args->>'p_sha256');
    WHEN 'file_managed_upload_scope' THEN
        PERFORM chat.file_managed_upload_scope(p_args->>'p_key',p_args->>'p_as',p_args->>'p_chat',p_args->>'p_item');
    WHEN 'file_place_as' THEN
        SELECT COALESCE(jsonb_agg(to_jsonb(f)),'[]'::jsonb) INTO r FROM chat.file_place_as(p_args->>'p_staging_key',p_args->>'p_chat_id',
            p_args->>'p_as_user_id',p_args->>'p_file_name',p_args->>'p_folder',
            CASE WHEN jsonb_typeof(p_args->'p_source_message_ids')='array'
                THEN ARRAY(SELECT jsonb_array_elements_text(p_args->'p_source_message_ids')) END,
            COALESCE((p_args->>'p_read_only')::boolean,false)) f;
    ELSE
        RAISE EXCEPTION 'Only a new file''s upload and place can be made for an account' USING HINT='file_transfer_denied';
    END CASE;
    PERFORM set_config('request.jwt.claims',COALESCE(claims,''),true),set_config('request.jwt.claim.sub',COALESCE(sub,''),true);
    RETURN r;
EXCEPTION WHEN OTHERS THEN
    PERFORM set_config('request.jwt.claims',COALESCE(claims,''),true),set_config('request.jwt.claim.sub',COALESCE(sub,''),true);
    RAISE;
END $function$
;
REVOKE ALL ON FUNCTION chat.attachments_call_for(uuid,text,jsonb) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION chat.attachments_call_for(uuid,text,jsonb) TO service_role;

CREATE OR REPLACE FUNCTION chat_private.bot_api_send_message(p_bot text, p_args jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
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
$function$
;
REVOKE ALL ON FUNCTION chat_private.bot_api_send_message(text,jsonb) FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION chat_private.bot_api_message(p_row jsonb, p_bot text)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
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
$function$
;
REVOKE ALL ON FUNCTION chat_private.bot_api_message(jsonb,text) FROM PUBLIC, anon, authenticated, service_role;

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
$function$
;
REVOKE ALL ON FUNCTION chat.bot_api_call(text,text,jsonb) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION chat.bot_api_call(text,text,jsonb) TO service_role;

CREATE OR REPLACE FUNCTION chat.apply_default_recipients()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
BEGIN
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
END;
$function$
;
REVOKE ALL ON FUNCTION chat.apply_default_recipients() FROM PUBLIC, anon, authenticated, service_role;

DROP FUNCTION chat_private.bot_api_send_document(text, jsonb);
DROP FUNCTION chat_private.bot_api_sent(text, text, chat.messages_view, text[]);
DROP FUNCTION chat_private.bot_api_addressing(text, jsonb);
DROP FUNCTION chat_private.bot_api_upload(text);
DROP FUNCTION chat_private.bot_api_document_max_bytes();
DROP FUNCTION chat_private.bot_api_document_check(text, jsonb);
DROP FUNCTION chat_private.bot_api_checked(jsonb);
DROP FUNCTION chat_private.bot_api_upload_release(text, text);
DROP FUNCTION chat_private.addressed_recipients(text, text, text[], text, jsonb, boolean, text, text);

DELETE FROM gugu_install.releases WHERE version = '20261220210000_bot_api_send_document';
NOTIFY pgrst, 'reload schema';
COMMIT;
