-- Rollback of 20261220120000_recipients_named_or_none: the predecessors' bodies (20261205210000, 20261219140000,
-- chat.create_topic as 20261101140500 wrote the notice).
BEGIN;
SET LOCAL lock_timeout = '5s';
SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('gugu:foundation-install:v1', 0));
DO $order$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM gugu_install.releases WHERE version = '20261220120000_recipients_named_or_none')
       OR EXISTS (SELECT 1 FROM gugu_install.releases WHERE version <> 'foundation-v1' AND version > '20261220120000_recipients_named_or_none') THEN
        RAISE EXCEPTION '20261220120000_recipients_named_or_none rollback requires its release and no later release';
    END IF;
END $order$;

CREATE FUNCTION pg_temp.replace_keeping_grants(p_fn regprocedure, p_definition text) RETURNS void
LANGUAGE plpgsql AS $$
DECLARE acl aclitem[]; permission record;
BEGIN
    SELECT COALESCE(p.proacl, acldefault('f', p.proowner)) INTO acl FROM pg_proc p WHERE p.oid = p_fn;
    EXECUTE p_definition;
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC, anon, authenticated, service_role', p_fn);
    FOR permission IN SELECT grantee, bool_or(is_grantable) AS grantable
      FROM aclexplode(acl) WHERE privilege_type = 'EXECUTE' GROUP BY grantee LOOP
        EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO %s%s', p_fn,
          CASE WHEN permission.grantee = 0 THEN 'PUBLIC' ELSE quote_ident(pg_get_userbyid(permission.grantee)) END,
          CASE WHEN permission.grantable THEN ' WITH GRANT OPTION' ELSE '' END);
    END LOOP;
END $$;

CREATE OR REPLACE FUNCTION chat.message_wakes_agent(p_agent_user_id text, p_listen_mode text, p_notification_level text, p_chat_kind text, p_sender_user_id text, p_sender_is_agent boolean, p_sender_is_creator boolean, p_to_user_ids text[], p_is_whisper boolean, p_reply_target text, p_client_message_id text)
 RETURNS boolean
 LANGUAGE sql
 IMMUTABLE
AS $function$
    SELECT NOT chat_private.is_turn_failure(p_client_message_id) AND COALESCE(
        p_agent_user_id IS DISTINCT FROM p_sender_user_id
        AND CASE
            WHEN f.directed THEN
                (f.named OR f.everyone)
                AND chat.member_accepts_delivery(p_notification_level, p_sender_is_creator, f.named)
            ELSE
                -- whisper 必定向(表上有 CHECK);这里不靠它 —— 没有收件人的 whisper 谁也不唤醒。
                NOT COALESCE(p_is_whisper, false)
                AND p_chat_kind IN ('group', 'topic')
                -- #6860 没有发信人 = 服务端写的旁白(入群、agent 较多);没点名就不是请求,谁也不唤醒。
                AND p_sender_user_id IS NOT NULL
                AND NOT COALESCE(p_sender_is_agent, false)
                AND p_listen_mode = 'active'
                AND chat.member_accepts_delivery(p_notification_level, p_sender_is_creator, false)
        END,
        false)
    FROM (
        SELECT
            COALESCE(cardinality(p_to_user_ids), 0) > 0
                OR (p_reply_target IS NOT NULL AND p_reply_target IS DISTINCT FROM p_sender_user_id)
                OR d.peer                                                                AS directed,
            COALESCE(p_agent_user_id = ANY (p_to_user_ids), false)
                OR (NOT COALESCE(p_is_whisper, false)
                    AND COALESCE(p_agent_user_id = p_reply_target, false))
                OR d.peer                                                                    AS named,
            NOT COALESCE(p_is_whisper, false)
                AND COALESCE('*' = ANY (p_to_user_ids), false)                           AS everyone
        FROM (
            -- 私聊里人发的、没点名的话,收件人就是对端(调用方只把本 chat 的成员、且不是发信人的那位传进来)。
            SELECT p_chat_kind IN ('dm', 'ai')
                   AND p_sender_user_id IS NOT NULL
                   AND NOT COALESCE(p_sender_is_agent, false)
                   AND COALESCE(cardinality(p_to_user_ids), 0) = 0 AS peer
        ) d
    ) f;
$function$;

CREATE OR REPLACE FUNCTION chat.apply_default_recipients() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
BEGIN
  IF NOT NEW.is_whisper AND NEW.to_user_ids IS NULL THEN
    NEW.to_user_ids := chat_private.default_recipients(NEW.chat_id, NEW.sender_user_id, NEW.reply_to_message_id,
      chat_private.annotation_file_items(NEW.annotations));
  END IF;
  RETURN NEW;
END;
$$;

DO $wakes$
DECLARE
    target regprocedure;
    def text;
    old constant text := 'chat_private.message_never_wakes(NEW.content_type, NEW.reply_to_message_id, NEW.client_message_id)';
    new constant text := 'chat.message_wakes_nobody(NEW.content_type, NEW.reply_to_message_id)';
BEGIN
    FOREACH target IN ARRAY ARRAY['chat.record_message_agent_wakes()'::regprocedure, 'chat.enqueue_agent_deliver_device_command()'::regprocedure] LOOP
        def := pg_get_functiondef(target);
        IF array_length(string_to_array(def, old), 1) - 1 <> 1 THEN
            RAISE EXCEPTION 'Unexpected % definition', target;
        END IF;
        PERFORM pg_temp.replace_keeping_grants(target, replace(def, old, new));
    END LOOP;
END $wakes$;
DROP FUNCTION chat_private.message_never_wakes(text,text,text);
DROP FUNCTION chat_private.message_is_directed(text,text,text[],text);

DO $preview$
DECLARE
    target constant regprocedure := 'chat.preview_message_notifications(text,text[],text,jsonb)'::regprocedure;
    def text := pg_get_functiondef(target);
    new constant text := '''directed'', targets IS NOT NULL OR';
BEGIN
    IF (length(def) - length(replace(def, new, ''))) / length(new) <> 1 THEN
        RAISE EXCEPTION 'Unexpected chat.preview_message_notifications definition';
    END IF;
    PERFORM pg_temp.replace_keeping_grants(target, replace(def, new, '''directed'', COALESCE(cardinality(targets),0) > 0 OR'));
END $preview$;

DO $topic$
DECLARE
    target regprocedure;
    def text;
    cols constant text := 'INSERT INTO chat.messages (id, chat_id, sender_user_id, content, content_type, client_message_id, to_user_ids)';
    vals constant text := E'''topic-opened:'' || v_chat_id,\n            ''{}''\n        )';
BEGIN
    SELECT p.oid::regprocedure INTO STRICT target FROM pg_proc p
     WHERE p.pronamespace = 'chat'::regnamespace AND p.proname = 'create_topic';
    def := pg_get_functiondef(target);
    IF (length(def) - length(replace(def, cols, ''))) / length(cols) <> 1
       OR (length(def) - length(replace(def, vals, ''))) / length(vals) <> 1 THEN
        RAISE EXCEPTION 'Unexpected chat.create_topic definition';
    END IF;
    PERFORM pg_temp.replace_keeping_grants(target,
        replace(replace(def, cols, 'INSERT INTO chat.messages (id, chat_id, sender_user_id, content, content_type, client_message_id)'),
                vals, E'''topic-opened:'' || v_chat_id\n        )'));
END $topic$;

DO $forward$
DECLARE
    target constant regprocedure := 'chat.attachment_forward(text,text,text,text,text[],text,boolean,boolean,uuid,integer,text,text)';
    def text := pg_get_functiondef(target);
    new constant text := 'p_sender_user_id, p_to_user_ids,';
    new_default constant text := 'p_to_user_ids text[] DEFAULT NULL::text[]';
BEGIN
    IF array_length(string_to_array(def, new), 1) - 1 <> 2 OR array_length(string_to_array(def, new_default), 1) - 1 <> 1 THEN
        RAISE EXCEPTION 'Unexpected chat.attachment_forward definition';
    END IF;
    PERFORM pg_temp.replace_keeping_grants(target, replace(replace(def, new, 'p_sender_user_id, COALESCE(p_to_user_ids, ''{}''),'),
        new_default, 'p_to_user_ids text[] DEFAULT ''{}''::text[]'));
END $forward$;

DROP FUNCTION pg_temp.replace_keeping_grants(regprocedure, text);
DELETE FROM gugu_install.releases WHERE version = '20261220120000_recipients_named_or_none';
NOTIFY pgrst, 'reload schema';
COMMIT;
