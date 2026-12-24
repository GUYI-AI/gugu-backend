-- An agent says whom it wakes; an empty list wakes no one, whoever sends it.
--
-- Before: to_user_ids '{}' woke the same people as NULL (chat.message_wakes_agent counted a message as directed only
-- when the list had a name), so "address no one" from a person woke every active agent. An agent's unaddressed
-- message woke no active agent at all, by a condition on the sender (`NOT p_sender_is_agent`, added without a recorded
-- reason in the first agent routing and carried since); the owner rejected that special case.
--
-- One rule for every sender:
--   to_user_ids NULL — not addressed: the default recipients (a reply's, a file comment's), else the active agents.
--   to_user_ids '{}' — addressed to no one: posted for everyone to read, wakes no agent.
--   names / '*'      — those names / everyone.
-- With the sender condition gone, an agent's NULL would wake the active agents, and two active agents could wake each
-- other without end. So an agent's group or topic message the wake rule would count as undirected must say which it is:
-- refused at the write (chat.apply_default_recipients), for every way a message is inserted, by the same predicate the
-- wake rule asks (chat_private.message_is_directed). A reply that found recipients (inherited, or the replied author)
-- goes through; one that did not (to its own message that named no one, to a line with no sender, to a deleted one) is
-- refused like any other. A person's NULL is unchanged. In a private chat NULL
-- means the other side, now for every sender: the peer's sender test went too. It only ever mattered in a chat of two
-- agents, which no product path creates (chat.get_or_create_dm seats the signed-in person and the target); if one is
-- ever supported, the refusal extends to private chats rather than this special case coming back.
-- Rows that wake no one anyway (cards, widgets, turn-failure notices) are not refused; the "opened a topic" notice
-- chat.create_topic writes for an agent now says '{}'.
--
-- The composer's preview reads the same rule: '{}' is directed (chat.preview_message_notifications).
-- Stored wakes are untouched; only messages written afterwards change.
-- Rollback: ops/rollback-recipients-named-or-none.sql.
SET LOCAL lock_timeout = '5s';

-- Replacing a function also invokes the installed API-close DDL guard: put back exactly its predecessor's EXECUTE
-- grants (as 20261219130000 does).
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

-- Whether a row wakes no one whatever it is addressed to: a card, a widget and the like (chat.message_wakes_nobody), or a
-- turn-failure notice (chat_private.is_turn_failure). The wake triggers ask this, and so does the refusal below, so what
-- needs recipients and what can wake are one definition. chat.message_wakes_nobody keeps its signature and its other
-- callers (seven triggers that ask it for their own purposes).
CREATE FUNCTION chat_private.message_never_wakes(p_content_type text, p_reply_to_message_id text, p_client_message_id text)
RETURNS boolean LANGUAGE sql STABLE SET search_path = '' AS $$
  SELECT chat.message_wakes_nobody(p_content_type, p_reply_to_message_id) OR chat_private.is_turn_failure(p_client_message_id);
$$;
REVOKE ALL ON FUNCTION chat_private.message_never_wakes(text,text,text) FROM PUBLIC, anon, authenticated, service_role;

-- @@@directed - whether a message is addressed: a list (an empty one too: to no one), a reply to someone else (p_reply_target
-- is chat.message_reply_routing_target of the replied message: NULL when it has no sender, is deleted or is a whisper), or
-- in a private chat the other side. The wake rule and the refusal below both ask this, so the message the wake rule
-- would send to every active agent is the one an agent cannot write.
CREATE FUNCTION chat_private.message_is_directed(p_chat_kind text, p_sender_user_id text, p_to_user_ids text[], p_reply_target text)
RETURNS boolean LANGUAGE sql IMMUTABLE AS $$
  SELECT p_to_user_ids IS NOT NULL
      OR (p_reply_target IS NOT NULL AND p_reply_target IS DISTINCT FROM p_sender_user_id)
      OR (p_chat_kind IN ('dm', 'ai') AND p_sender_user_id IS NOT NULL);
$$;
REVOKE ALL ON FUNCTION chat_private.message_is_directed(text,text,text[],text) FROM PUBLIC, anon, authenticated, service_role;

-- 20261205210000's body; four edits: "directed" is chat_private.message_is_directed; '{}' counts as directed (named by no
-- one, so it wakes no one); neither the
-- undirected branch nor the private-chat peer asks who the sender is any more (p_sender_is_agent stays in the signature,
-- unread); and the turn-failure test moves to chat_private.message_never_wakes, which the wake triggers ask before they
-- call this (p_client_message_id stays in the signature, unread).
CREATE OR REPLACE FUNCTION chat.message_wakes_agent(p_agent_user_id text, p_listen_mode text, p_notification_level text, p_chat_kind text, p_sender_user_id text, p_sender_is_agent boolean, p_sender_is_creator boolean, p_to_user_ids text[], p_is_whisper boolean, p_reply_target text, p_client_message_id text)
 RETURNS boolean
 LANGUAGE sql
 IMMUTABLE
AS $function$
    SELECT COALESCE(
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
                AND p_listen_mode = 'active'
                AND chat.member_accepts_delivery(p_notification_level, p_sender_is_creator, false)
        END,
        false)
    FROM (
        SELECT
            chat_private.message_is_directed(p_chat_kind, p_sender_user_id, p_to_user_ids, p_reply_target) AS directed,
            COALESCE(p_agent_user_id = ANY (p_to_user_ids), false)
                OR (NOT COALESCE(p_is_whisper, false)
                    AND COALESCE(p_agent_user_id = p_reply_target, false))
                OR d.peer                                                                    AS named,
            NOT COALESCE(p_is_whisper, false)
                AND COALESCE('*' = ANY (p_to_user_ids), false)                           AS everyone
        FROM (
            -- 私聊里没点名的话(NULL),收件人就是对端,谁发的都一样(调用方只把本 chat 的成员、且不是发信人的那位传进来)。
            SELECT p_chat_kind IN ('dm', 'ai')
                   AND p_sender_user_id IS NOT NULL
                   AND p_to_user_ids IS NULL AS peer
        ) d
    ) f;
$function$;

-- 20261219140000's body; the refusal is new. It runs after the defaults, so a reply or a file comment that found
-- recipients goes through. An agent's group or topic row that is still undirected (chat_private.message_is_directed, as
-- the wake rule asks it: a reply to its own message, to a line with no sender or to a deleted one is not directed) is
-- refused, and only a row that could wake anyone (chat_private.message_never_wakes, as the wake triggers ask it).
CREATE OR REPLACE FUNCTION chat.apply_default_recipients() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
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
$$;

-- The two wake triggers ask the same question as the refusal: chat_private.message_never_wakes.
DO $wakes$
DECLARE
    target regprocedure;
    def text;
    old constant text := 'chat.message_wakes_nobody(NEW.content_type, NEW.reply_to_message_id)';
    new constant text := 'chat_private.message_never_wakes(NEW.content_type, NEW.reply_to_message_id, NEW.client_message_id)';
BEGIN
    FOREACH target IN ARRAY ARRAY['chat.record_message_agent_wakes()'::regprocedure, 'chat.enqueue_agent_deliver_device_command()'::regprocedure] LOOP
        def := pg_get_functiondef(target);
        IF array_length(string_to_array(def, old), 1) - 1 <> 1 THEN
            RAISE EXCEPTION 'Unexpected % definition', target;
        END IF;
        PERFORM pg_temp.replace_keeping_grants(target, replace(def, old, new));
    END LOOP;
END $wakes$;

-- The preview's "directed" is the wake rule's: a list, even an empty one, or a reply to someone else.
DO $preview$
DECLARE
    target constant regprocedure := 'chat.preview_message_notifications(text,text[],text,jsonb)'::regprocedure;
    def text := pg_get_functiondef(target);
    old constant text := '''directed'', COALESCE(cardinality(targets),0) > 0 OR';
BEGIN
    IF (length(def) - length(replace(def, old, ''))) / length(old) <> 1 THEN
        RAISE EXCEPTION 'Unexpected chat.preview_message_notifications definition';
    END IF;
    PERFORM pg_temp.replace_keeping_grants(target, replace(def, old, '''directed'', targets IS NOT NULL OR'));
END $preview$;

-- The "opened a topic" notice an agent's chat.create_topic writes in the source group informs and wakes no one, as it
-- did under the sender condition: it says so with '{}' instead of leaving to_user_ids NULL.
DO $topic$
DECLARE
    target regprocedure;
    def text;
    cols constant text := 'INSERT INTO chat.messages (id, chat_id, sender_user_id, content, content_type, client_message_id)';
    vals constant text := E'''topic-opened:'' || v_chat_id\n        )';
BEGIN
    SELECT p.oid::regprocedure INTO STRICT target FROM pg_proc p
     WHERE p.pronamespace = 'chat'::regnamespace AND p.proname = 'create_topic';
    def := pg_get_functiondef(target);
    IF (length(def) - length(replace(def, cols, ''))) / length(cols) <> 1
       OR (length(def) - length(replace(def, vals, ''))) / length(vals) <> 1 THEN
        RAISE EXCEPTION 'Unexpected chat.create_topic definition';
    END IF;
    PERFORM pg_temp.replace_keeping_grants(target,
        replace(replace(def, cols, 'INSERT INTO chat.messages (id, chat_id, sender_user_id, content, content_type, client_message_id, to_user_ids)'),
                vals, E'''topic-opened:'' || v_chat_id,\n            ''{}''\n        )'));
END $topic$;

-- chat.attachment_forward read "no recipients given" as '{}' itself (in its body and as its parameter's default), the
-- cause 20261219130000 took out of the other file writers: a forwarded file with no @ now goes where a sent one goes. Patched from its live definition (as 20261220090000 leaves it); grants kept.
DO $forward$
DECLARE
    target constant regprocedure := 'chat.attachment_forward(text,text,text,text,text[],text,boolean,boolean,uuid,integer,text,text)';
    def text := pg_get_functiondef(target);
    old constant text := 'p_sender_user_id, COALESCE(p_to_user_ids, ''{}''),';
    old_default constant text := 'p_to_user_ids text[] DEFAULT ''{}''::text[]';
BEGIN
    IF array_length(string_to_array(def, old), 1) - 1 <> 2 OR array_length(string_to_array(def, old_default), 1) - 1 <> 1 THEN
        RAISE EXCEPTION 'Unexpected chat.attachment_forward definition';
    END IF;
    PERFORM pg_temp.replace_keeping_grants(target, replace(replace(def, old, 'p_sender_user_id, p_to_user_ids,'),
        old_default, 'p_to_user_ids text[] DEFAULT NULL::text[]'));
END $forward$;
DROP FUNCTION pg_temp.replace_keeping_grants(regprocedure, text);
NOTIFY pgrst, 'reload schema';
