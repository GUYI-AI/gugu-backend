-- Group bots (20261220190000_bots_as_agents): what a run of the Bot API on a shared test deployment found.
--   1. A text file a member sends (txt, md, csv, …: a live document, 20261203000000) is held as its text, not as an
--      object. getFile answered it 200 and its download 404: the bot read files on a path of its own
--      (chat_private.bot_api_file), which knew no live document. A bot now reads a file the way a member does, through
--      the attachments function's own resolve and download (file-transfer-core, from bot-api/files.ts): its database
--      calls are the member's (chat.file_resolve_as, chat.file_transfer_download_as, chat.workspace_get_as), made as
--      the bot by chat.bot_api_call '_file_call', and a text document's text is the file service's as it is now (edits
--      not yet stored included), read as the bot (services/files: a service-keyed read as the agent it names). The
--      bot's own path is dropped. A file with no bytes for the bot is refused by getFile with the reason its download
--      would meet, never 200 and then 404 (bot-api/files.ts, one rule for both).
--   2. reply_to_message.from was {is_bot: true, first_name: ""} with a made-up id when a member replied to their own
--      message (seen on a file, the case the run tried). identity.pull_agent_inbox_v2's named_identities left out the
--      sender even when the envelope names them (the quoted author, a recipient). It now names everyone the envelope
--      names; every reader of the row reads the quoted author there.
--   3. A bot's creator who is not a manager, changing its listen mode, was refused with
--      'agent_owner_or_group_manager_required', which says the agent's owner may. For a bot it may not (only the
--      group's owner and admins, 20261220190000). Whether the agent's owner may is now decided once, and both the
--      owner branch of the rule and the refusal read it: a bot is refused 'group_manager_required', the code every
--      group-manager-only action raises. The permission is unchanged; an ordinary agent keeps its text.
--   4. A bot removed from its group and added back by its owner (chat.add_group_agent, no listen mode given) was
--      seated active: the parameter's default was 'active', and only identity.create_group_bot asked for passive. The
--      default is now decided by chat.add_group_agent for every caller: passive for a bot, active for any other agent;
--      a listen mode given explicitly still wins. create_group_bot passes none and takes that rule.
-- (getFile's file_path is percent-encoded per segment by bot-api, which decodes it on the file route.)
-- The live definitions are patched in place (pg_get_functiondef), each edit checked to match exactly once, and their
-- grants restated (the installation DDL guard closes every replacement).
-- Rollback: ops/rollback-bot-api-devdb-fixes.sql.
SET LOCAL lock_timeout = '5s';

-- ── Files ───────────────────────────────────────────────────────────────────────────────────────────────────────────
-- A member's file read (file-transfer-core: file-resolve, file-download) made by bot-api for a bot: the calls a member's
-- attachments function makes with the member's token, here as the bot (chat.bot_api_call has set its claims, so each
-- call decides for the bot as it decides for any agent). Only these three; the reader is the bot, whatever is passed.
CREATE FUNCTION chat_private.bot_api_file_call(p_bot text, p_args jsonb) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
    v_args jsonb := COALESCE(p_args->'args', '{}');
BEGIN
    IF p_args->>'fn' IS NULL OR p_args->>'fn' NOT IN ('file_resolve_as', 'file_transfer_download_as', 'workspace_get_as') THEN
        RAISE EXCEPTION 'Not a file call: %', p_args->>'fn';
    END IF;
    IF COALESCE(v_args->>'p_as', v_args->>'p_as_user_id', p_bot) IS DISTINCT FROM p_bot THEN
        RAISE EXCEPTION 'A bot reads files as itself' USING ERRCODE = '42501';
    END IF;
    RETURN jsonb_build_object('ok', true, 'result', CASE p_args->>'fn'
        WHEN 'file_resolve_as' THEN chat.file_resolve_as(v_args->'p_ref', p_bot)
        WHEN 'file_transfer_download_as' THEN chat.file_transfer_download_as(v_args->'p_ref', p_bot, (v_args->>'p_id')::uuid)
        WHEN 'workspace_get_as' THEN (SELECT COALESCE(jsonb_agg(to_jsonb(w)), '[]'::jsonb)
                                        FROM chat.workspace_get_as(v_args->>'p_item_id', p_bot) w)
    END);
END;
$$;
REVOKE ALL ON FUNCTION chat_private.bot_api_file_call(text, jsonb) FROM PUBLIC, anon, authenticated, service_role;

DO $call$
DECLARE
    def text := pg_get_functiondef('chat.bot_api_call(text,text,jsonb)'::regprocedure);
    anchor constant text := $a$        WHEN 'getfile' THEN chat_private.bot_api_file(v_bot, COALESCE(p_args, '{}'::jsonb), false)
        WHEN '_file' THEN chat_private.bot_api_file(v_bot, COALESCE(p_args, '{}'::jsonb), true)
$a$;
BEGIN
    IF (length(def) - length(replace(def, anchor, ''))) / length(anchor) <> 1 THEN
        RAISE EXCEPTION 'Unexpected chat.bot_api_call definition';
    END IF;
    EXECUTE replace(def, anchor, $b$        -- A file is read as a member reads it (bot-api files.ts): the bot the token is, then the member's calls as it.
        WHEN '_bot' THEN jsonb_build_object('ok', true, 'result', jsonb_build_object('user_id', v_bot))
        WHEN '_file_call' THEN chat_private.bot_api_file_call(v_bot, COALESCE(p_args, '{}'::jsonb))
$b$);
END $call$;
REVOKE ALL ON FUNCTION chat.bot_api_call(text, text, jsonb) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION chat.bot_api_call(text, text, jsonb) TO service_role;

DROP FUNCTION chat_private.bot_api_file(text, jsonb, boolean);

-- ── Replies ─────────────────────────────────────────────────────────────────────────────────────────────────────────
DO $pull$
DECLARE
    def text := pg_get_functiondef('identity.pull_agent_inbox_v2(text,text,bigint,integer,jsonb,bigint,boolean)'::regprocedure);
    anchor constant text := $a$         -- Everyone the envelope names besides the sender (whom it is for, whose message it quotes), as the host
         -- read them from identity.users one call later: {id: {type, display_name, gugu_number}}.
         COALESCE((
             SELECT jsonb_object_agg(u.id, jsonb_build_object('type', u.type, 'display_name', u.display_name, 'gugu_number', u.gugu_number))
               FROM identity.users u
              WHERE u.id = ANY (array_append(COALESCE(page.to_user_ids, '{}'::text[]), rm.sender_user_id))
                AND u.id IS DISTINCT FROM page.sender_user_id
         ), '{}'::jsonb),
$a$;
BEGIN
    IF (length(def) - length(replace(def, anchor, ''))) / length(anchor) <> 1 THEN
        RAISE EXCEPTION 'Unexpected identity.pull_agent_inbox_v2 definition';
    END IF;
    EXECUTE replace(def, anchor, $b$         -- Everyone the envelope names (whom it is for, whose message it quotes: the sender too, replying to their own
         -- message), as the host read them from identity.users one call later: {id: {type, display_name, gugu_number}}.
         COALESCE((
             SELECT jsonb_object_agg(u.id, jsonb_build_object('type', u.type, 'display_name', u.display_name, 'gugu_number', u.gugu_number))
               FROM identity.users u
              WHERE u.id = ANY (array_append(COALESCE(page.to_user_ids, '{}'::text[]), rm.sender_user_id))
         ), '{}'::jsonb),
$b$);
END $pull$;
REVOKE ALL ON FUNCTION identity.pull_agent_inbox_v2(text, text, bigint, integer, jsonb, bigint, boolean) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION identity.pull_agent_inbox_v2(text, text, bigint, integer, jsonb, bigint, boolean) TO service_role, authenticated;

-- ── Listen mode ─────────────────────────────────────────────────────────────────────────────────────────────────────
-- Whether the agent's owner may change it is decided once (not a bot: a bot's listen mode is its group managers',
-- 20261220190000); the owner branch of the rule and the refusal both read that.
DO $listen$
DECLARE
    def text := pg_get_functiondef('chat.set_agent_listen_mode_as(text,text,text,text)'::regprocedure);
    anchors constant text[] := ARRAY[
$a$DECLARE v_actor TEXT := chat.require_group_actor(p_as_user_id);
BEGIN
$a$,
$a$(h.id = v_actor AND NOT identity.is_bot(a.id))$a$,
$a$        RAISE EXCEPTION 'agent_owner_or_group_manager_required' USING ERRCODE = '42501';
$a$];
    replacements constant text[] := ARRAY[
$b$DECLARE v_actor TEXT := chat.require_group_actor(p_as_user_id);
    v_owner_may boolean := NOT identity.is_bot(p_agent_user_id);
BEGIN
$b$,
$b$(h.id = v_actor AND v_owner_may)$b$,
$b$        RAISE EXCEPTION '%', CASE WHEN v_owner_may THEN 'agent_owner_or_group_manager_required' ELSE 'group_manager_required' END
            USING ERRCODE = '42501';
$b$];
BEGIN
    FOR i IN 1 .. cardinality(anchors) LOOP
        IF (length(def) - length(replace(def, anchors[i], ''))) / length(anchors[i]) <> 1 THEN
            RAISE EXCEPTION 'Unexpected chat.set_agent_listen_mode_as definition (edit %)', i;
        END IF;
        def := replace(def, anchors[i], replacements[i]);
    END LOOP;
    EXECUTE def;
END $listen$;
REVOKE ALL ON FUNCTION chat.set_agent_listen_mode_as(text, text, text, text) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION chat.set_agent_listen_mode_as(text, text, text, text) TO authenticated;

-- ── Seat a bot passive ──────────────────────────────────────────────────────────────────────────────────────────────
-- chat.add_group_agent's listen mode defaults to NULL, resolved in the function: passive for a bot, active (the old
-- default) for any other agent. The signature (names, types, a defaulted last argument) is unchanged, so every call
-- resolves as before; one that passes a listen mode gets it.
DO $add$
DECLARE
    def text := pg_get_functiondef('chat.add_group_agent(text,text,text,text,boolean,text)'::regprocedure);
    anchors constant text[] := ARRAY[
$a$p_listen_mode text DEFAULT 'active'::text)$a$,
$a$    v_result JSONB;
BEGIN
$a$];
    replacements constant text[] := ARRAY[
$b$p_listen_mode text DEFAULT NULL::text)$b$,
$b$    v_result JSONB;
BEGIN
    p_listen_mode := COALESCE(p_listen_mode, CASE WHEN identity.is_bot(p_agent_user_id) THEN 'passive' ELSE 'active' END);
$b$];
BEGIN
    FOR i IN 1 .. cardinality(anchors) LOOP
        IF (length(def) - length(replace(def, anchors[i], ''))) / length(anchors[i]) <> 1 THEN
            RAISE EXCEPTION 'Unexpected chat.add_group_agent definition (edit %)', i;
        END IF;
        def := replace(def, anchors[i], replacements[i]);
    END LOOP;
    EXECUTE def;
END $add$;
REVOKE ALL ON FUNCTION chat.add_group_agent(text, text, text, text, boolean, text) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION chat.add_group_agent(text, text, text, text, boolean, text) TO authenticated, service_role;

-- identity.create_group_bot seats its bot by that rule instead of a 'passive' of its own.
DO $create$
DECLARE
    def text := pg_get_functiondef('identity.create_group_bot(text,text,text)'::regprocedure);
    anchor constant text := $a$chat.add_group_agent(p_chat_id, v_bot, NULL, v_owner, false, 'passive')$a$;
BEGIN
    IF (length(def) - length(replace(def, anchor, ''))) / length(anchor) <> 1 THEN
        RAISE EXCEPTION 'Unexpected identity.create_group_bot definition';
    END IF;
    EXECUTE replace(def, anchor, $b$chat.add_group_agent(p_chat_id, v_bot, NULL, v_owner)$b$);
END $create$;
REVOKE ALL ON FUNCTION identity.create_group_bot(text, text, text) FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION identity.create_group_bot(text, text, text) TO authenticated;
