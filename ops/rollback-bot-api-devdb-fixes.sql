-- Rollback of 20261220220000_bot_api_devdb_fixes.sql to the state dev had with 20261220210000_bot_api_send_document installed:
-- the functions the release changed or dropped, as that database had them (pg_get_functiondef) with their grants
-- restated from their ACL (chat_private.bot_api_file, chat.bot_api_call, identity.pull_agent_inbox_v2,
-- chat.set_agent_listen_mode_as, chat.add_group_agent, identity.create_group_bot), and the one it added dropped (chat_private.bot_api_file_call). Roll back the bot-api
-- edge function of this release with it: that one reads files through '_bot' and '_file_call', which the restored
-- chat.bot_api_call does not answer (its getFile and file route answer 404 until it is rolled back too). The file
-- service's service-keyed read as an agent needs no rollback: nothing else sends one.
BEGIN;
SET LOCAL lock_timeout = '5s';
SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('gugu:foundation-install:v1', 0));
DO $order$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM gugu_install.releases WHERE version = '20261220220000_bot_api_devdb_fixes')
       OR EXISTS (SELECT 1 FROM gugu_install.releases WHERE version <> 'foundation-v1' AND version > '20261220220000_bot_api_devdb_fixes') THEN
        RAISE EXCEPTION '20261220220000_bot_api_devdb_fixes rollback requires its release and no later release';
    END IF;
END $order$;

CREATE OR REPLACE FUNCTION chat_private.bot_api_file(p_bot text, p_args jsonb, p_storage boolean)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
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
$function$
;
REVOKE ALL ON FUNCTION chat_private.bot_api_file(text,jsonb,boolean) FROM PUBLIC, anon, authenticated, service_role;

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

CREATE OR REPLACE FUNCTION identity.pull_agent_inbox_v2(p_agent_user_id text, p_chat_id text DEFAULT NULL::text, p_after_seq bigint DEFAULT NULL::bigint, p_limit integer DEFAULT 80, p_scan_after jsonb DEFAULT NULL::jsonb, p_scan_max_ingest_seq bigint DEFAULT NULL::bigint, p_group_rules_notices boolean DEFAULT false)
 RETURNS TABLE(chat_id text, chat_kind text, chat_public_id integer, chat_name text, chat_creator_user_id text, listen_mode text, notification_level text, last_read_seq bigint, id text, seq bigint, sender_user_id text, sender_type text, sender_display_name text, sender_gugu_number integer, content text, content_type text, to_user_ids text[], is_whisper boolean, reply_to_message_id text, reply_to_sender_user_id text, reply_to_content text, thread_root_id text, is_thread_root boolean, created_at timestamp with time zone, scan_max_ingest_seq bigint, via_app text, file_item_id uuid, file_version integer, file_blob_id uuid, group_rules text, named_identities jsonb, widget_id text, send_group_id uuid, send_group_size smallint, annotations jsonb, via_webhook uuid, via_webhook_name text, client_message_id text, is_sticker boolean)
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'chat', 'identity', 'public'
AS $function$
 DECLARE
     -- 这一次扫描的上界:首页取序列此刻的位置并随行返回,后续页原样传回。❌ 墙钟(#6327)。
     v_fence BIGINT;
 BEGIN
     -- 授权镜像 chat.can_act_as 的身份半边(fail-closed):调用者是该 agent 本人,或拥有该 agent。
     IF (SELECT auth.uid()) IS NULL THEN
         RAISE EXCEPTION 'not authenticated';
     END IF;
     IF NOT (
         p_agent_user_id = (SELECT auth.uid()::text)
         OR EXISTS (
             SELECT 1 FROM identity.users u
             WHERE u.id = p_agent_user_id
               AND u.type = 'agent'
               AND u.owner_user_id = (SELECT auth.uid()::text)
         )
     ) THEN
         RAISE EXCEPTION 'not authorized to pull unread for %', p_agent_user_id;
     END IF;

     v_fence := COALESCE(
         p_scan_max_ingest_seq,
         pg_sequence_last_value(pg_get_serial_sequence('chat.messages', 'ingest_seq')::regclass),
         0
     );

     IF EXISTS (SELECT 1 FROM identity.users u WHERE u.id = p_agent_user_id AND u.session_archived_at IS NOT NULL) THEN RETURN; END IF;

     RETURN QUERY
     SELECT
         page.chat_id,
         page.kind,
         page.public_id,
         page.name,
         page.creator_user_id,
         page.listen_mode,
         page.notification_level,
         page.last_read_seq,
         page.id,
         page.seq,
         page.sender_user_id,
         su.type,
         CASE WHEN page.via_webhook IS NOT NULL THEN chat_private.group_webhook_name(page.via_webhook) WHEN page.sender_user_id IS NULL AND page.content_type<>'system' THEN '已注销用户' ELSE su.display_name END,
         su.gugu_number,
         page.content,
         page.content_type,
         page.to_user_ids,
         page.is_whisper,
         page.reply_to_message_id,
         rm.sender_user_id,
         rm.content,
         page.thread_root_id,
         page.is_thread_root,
         page.created_at,
         v_fence,
         page.via_app,
         -- ◇ 附件指针(agent 拿它去 attachments/urls 取字节)。
         page.file_item_id,
         page.file_version,
         page.file_blob_id,
         -- The rules in force on a group or topic line, as the agent's host read them through chat.chat_facts one
         -- call at a time: the line's own prompt, else (a topic) its source group's when the agent or the caller
         -- can see that group; '' when none. NULL for lines that are not rooms.
         CASE WHEN page.kind IN ('group', 'topic') THEN
             CASE
                 WHEN chat.group_prompt_present(page.group_prompt) THEN page.group_prompt
                 WHEN page.kind = 'topic' AND page.source_chat_id IS NOT NULL
                      AND (chat.is_chat_member(page.source_chat_id, p_agent_user_id)
                           OR chat.is_chat_member(page.source_chat_id, (SELECT auth.uid()::text)))
                      THEN COALESCE((SELECT CASE WHEN chat.group_prompt_present(s.group_prompt) THEN s.group_prompt END
                                       FROM chat.chats s WHERE s.id = page.source_chat_id), '')
                 ELSE ''
             END
         END,
         -- Everyone the envelope names besides the sender (whom it is for, whose message it quotes), as the host
         -- read them from identity.users one call later: {id: {type, display_name, gugu_number}}.
         COALESCE((
             SELECT jsonb_object_agg(u.id, jsonb_build_object('type', u.type, 'display_name', u.display_name, 'gugu_number', u.gugu_number))
               FROM identity.users u
              WHERE u.id = ANY (array_append(COALESCE(page.to_user_ids, '{}'::text[]), rm.sender_user_id))
                AND u.id IS DISTINCT FROM page.sender_user_id
         ), '{}'::jsonb),
         wi.widget_id, page.send_group_id, page.send_group_size, page.annotations, page.via_webhook, chat_private.group_webhook_name(page.via_webhook), page.client_message_id, page.is_sticker
     FROM (
         SELECT woken.*
         FROM (
             -- 候选:读游标之后、入群之后、本次扫描上界之内、这条消息叫醒了这个 agent。
             -- OFFSET 0 keeps this a separate plan step: the wake check (most selective) runs before the
             -- receipt and block checks below, which then only see messages that woke this agent.
             SELECT
                 m.chat_id, c.kind, c.public_id, c.name, c.creator_user_id, c.group_prompt, c.source_chat_id,
                 cm.listen_mode, cm.notification_level, cm.last_read_seq,
                 m.id, m.seq, m.sender_user_id, m.content, m.content_type, m.to_user_ids, m.is_whisper,
                 m.reply_to_message_id, m.thread_root_id, m.is_thread_root, m.created_at, m.via_app,
                 m.file_item_id, m.file_version, m.file_blob_id, m.retracted_at, m.deleted_for_user_ids, m.send_group_id, m.send_group_size, m.annotations, m.via_webhook, m.client_message_id, m.is_sticker
             FROM chat.active_members cm
             JOIN chat.chats c    ON c.id = cm.chat_id
             JOIN chat.messages m ON m.chat_id = cm.chat_id
             WHERE cm.user_id = p_agent_user_id
               AND (p_chat_id IS NULL OR cm.chat_id = p_chat_id)
               AND c.status = 'active'
               AND m.deleted_at IS NULL
       AND NOT chat_private.is_turn_failure(m.client_message_id)
               -- A deregistered human/agent is not retroactively a system sender.
               AND (m.sender_user_id IS NOT NULL OR m.content_type = 'system' OR m.via_webhook IS NOT NULL)
               -- Stored group-rules notices (retired) go to no host. p_group_rules_notices is
               -- accepted and ignored: released hosts still pass it.
               AND (m.sender_user_id IS NOT NULL OR m.content_type <> 'system'
                    OR m.client_message_id IS NULL OR m.client_message_id NOT LIKE 'group-rules:%')
               AND m.seq > GREATEST(cm.last_read_seq, COALESCE(p_after_seq, 0))
               -- #5258 入群门:只投递 agent 在场之后到达的消息。入群前的历史归它自己按需回看,
               -- ❌ 不当积压推。与 hide_history_before 那道门同形(`>=`,同一 now() 时钟)。
               AND m.ingest_seq > cm.joined_ingest_seq
               AND m.ingest_seq <= v_fence
               AND (p_scan_after IS NULL OR
                    (m.chat_id, m.seq) > (p_scan_after->>'chat_id', (p_scan_after->>'seq')::BIGINT))
               -- @@@6400 「叫醒谁」在消息写入那一刻定下(chat.message_agent_wakes),这里只读结果。
               -- ❌ 再拿此刻的 to_user_ids / 回复目标 / 档位重判:它们事后会变(删 agent、注销、切档)。
               AND EXISTS (
                   SELECT 1 FROM chat.message_agent_wakes w
                   WHERE w.message_id = m.id
                     AND w.agent_user_id = p_agent_user_id
               )
             OFFSET 0
         ) woken
         WHERE NOT EXISTS (SELECT 1 FROM chat.message_agent_delivery_blocks b WHERE b.message_id = woken.id AND b.agent_user_id = p_agent_user_id)
           -- 已消费排除:水位可停滞(gap gate),精确读行才是逐条消费事实
           AND NOT EXISTS (
               SELECT 1 FROM chat.message_deliveries d
               WHERE d.message_id = woken.id
                 AND d.device_id = 'gugu-agent:' || p_agent_user_id
                 AND d.status = 'read'
           )
         ORDER BY woken.chat_id, woken.seq
         LIMIT GREATEST(COALESCE(p_limit, 80), 1)
     ) page
     -- 回复**预览**(给这个收件人看的上下文),按它的可读性裁剪;路由目标另算,见谓词的最后一个参数。
     -- Joined after the page is chosen: only returned rows pay for chat.can_read_message.
     LEFT JOIN chat.messages rm
            ON rm.id = page.reply_to_message_id
           AND rm.deleted_at IS NULL
           AND NOT rm.is_whisper
           -- @@@5856 **这个 agent** 读不读得到被回复的那一条:一条它入群前的消息被别人回复 + @ 它,
           -- 正文不许原样落到它主人的机器上。⚠️ 传 p_agent_user_id:auth.uid() 是调用方(主人),不是收件人。
           AND chat.can_read_message(rm.id, p_agent_user_id)
     LEFT JOIN identity.users su ON su.id = page.sender_user_id
     LEFT JOIN chat_private.widget_refs wi ON wi.message_id = page.id AND page.content_type = 'widget'
           AND page.retracted_at IS NULL AND NOT (page.deleted_for_user_ids ? p_agent_user_id)
     ORDER BY page.chat_id, page.seq;
 END;
 $function$
;
REVOKE ALL ON FUNCTION identity.pull_agent_inbox_v2(text,text,bigint,integer,jsonb,bigint,boolean) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION identity.pull_agent_inbox_v2(text,text,bigint,integer,jsonb,bigint,boolean) TO service_role, authenticated;

CREATE OR REPLACE FUNCTION chat.set_agent_listen_mode_as(p_chat_id text, p_agent_user_id text, p_mode text, p_as_user_id text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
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
$function$
;
REVOKE ALL ON FUNCTION chat.set_agent_listen_mode_as(text,text,text,text) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION chat.set_agent_listen_mode_as(text,text,text,text) TO authenticated;

CREATE OR REPLACE FUNCTION chat.add_group_agent(p_chat_id text, p_agent_user_id text, p_message text, p_as_user_id text, p_as_task boolean DEFAULT false, p_listen_mode text DEFAULT 'active'::text)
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
    PERFORM chat.lock_lines(ARRAY[p_chat_id]); -- @@@line-first: the line before the chats row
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
$function$
;
REVOKE ALL ON FUNCTION chat.add_group_agent(text,text,text,text,boolean,text) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION chat.add_group_agent(text,text,text,text,boolean,text) TO authenticated, service_role;

CREATE OR REPLACE FUNCTION identity.create_group_bot(p_chat_id text, p_display_name text, p_origin text DEFAULT NULL::text)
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
$function$
;
REVOKE ALL ON FUNCTION identity.create_group_bot(text,text,text) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION identity.create_group_bot(text,text,text) TO authenticated;

DROP FUNCTION chat_private.bot_api_file_call(text,jsonb);

DELETE FROM gugu_install.releases WHERE version = '20261220220000_bot_api_devdb_fixes';
NOTIFY pgrst, 'reload schema';
COMMIT;
