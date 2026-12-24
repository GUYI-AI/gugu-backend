-- Rollback of 20261219140000_comment_default_recipients: the predecessors' bodies (20261208173000, 20261208183000).
BEGIN;
SET LOCAL lock_timeout = '5s';
SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('gugu:foundation-install:v1', 0));
DO $order$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM gugu_install.releases WHERE version = '20261219140000_comment_default_recipients')
       OR EXISTS (SELECT 1 FROM gugu_install.releases WHERE version <> 'foundation-v1' AND version > '20261219140000_comment_default_recipients') THEN
        RAISE EXCEPTION '20261219140000_comment_default_recipients rollback requires its release and no later release';
    END IF;
END $order$;


DROP TRIGGER messages_a_recipient_default ON chat.messages;
DROP FUNCTION chat.apply_default_recipients();
CREATE FUNCTION chat.inherit_own_reply_recipients() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
BEGIN
  IF NEW.reply_to_message_id IS NOT NULL AND NOT NEW.is_whisper AND NEW.to_user_ids IS NULL THEN
    NEW.to_user_ids := chat_private.own_reply_recipients(NEW.chat_id, NEW.sender_user_id, NEW.reply_to_message_id);
  END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION chat.inherit_own_reply_recipients() FROM PUBLIC, anon, authenticated, service_role;
CREATE TRIGGER messages_a_own_reply_recipients BEFORE INSERT ON chat.messages
  FOR EACH ROW EXECUTE FUNCTION chat.inherit_own_reply_recipients();
ALTER TRIGGER messages_a_read_annotations ON chat.messages RENAME TO messages_take_annotations;

DROP FUNCTION chat.preview_message_notifications(text,text[],text,jsonb);
CREATE FUNCTION chat.preview_message_notifications(p_chat_id text, p_to_user_ids text[] DEFAULT NULL, p_reply_to_message_id text DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  actor text := (SELECT auth.uid()::text);
  sender_is_agent boolean;
  reply_call_author text;
  room chat.chats%ROWTYPE;
  targets text[];
  reply_author text;
  silent boolean;
  result jsonb;
BEGIN
  SELECT c.* INTO room FROM chat.chats c
   WHERE c.id = p_chat_id AND c.kind IN ('group', 'topic')
     AND chat.is_addressable_in(c.id, actor);
  IF actor IS NULL OR room.id IS NULL THEN RAISE EXCEPTION 'Conversation unavailable' USING ERRCODE='42501'; END IF;
  SELECT u.type = 'agent' INTO sender_is_agent
    FROM identity.users u WHERE u.id = actor;
  IF p_reply_to_message_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM chat.messages m WHERE m.id = p_reply_to_message_id AND m.chat_id = room.id
      AND chat.can_read_message(m.id, actor)
  ) THEN RAISE EXCEPTION 'Reply unavailable' USING ERRCODE='42501'; END IF;

  targets := COALESCE(p_to_user_ids, chat_private.own_reply_recipients(room.id, actor, p_reply_to_message_id));
  reply_author := chat.message_reply_routing_target(p_reply_to_message_id);
  reply_call_author := chat_private.reply_call_target(actor, reply_author);
  silent := chat.message_wakes_nobody('text', p_reply_to_message_id);
  WITH seats AS (
    SELECT m.user_id, m.listen_mode, m.notification_level FROM chat.active_members m WHERE m.chat_id = room.id
    UNION ALL
    -- Explicit addresses join source members to a topic before its wake trigger runs.
    SELECT m.user_id, 'passive', 'all' FROM chat.active_members m
     WHERE room.kind = 'topic' AND m.chat_id = room.source_chat_id AND m.user_id = ANY(targets)
       AND NOT chat.is_chat_member(room.id, m.user_id)
  ), members AS (
    SELECT s.*, u.type,
           COALESCE(u.id = ANY(targets), false) OR COALESCE(u.id = reply_call_author, false) AS named
      FROM seats s JOIN identity.users u ON u.id = s.user_id
     WHERE u.id <> actor
  ), audience AS (
    SELECT m.*,
           CASE WHEN type = 'agent' THEN NOT silent AND chat.message_wakes_agent(
             user_id, listen_mode, notification_level, room.kind, actor, sender_is_agent, actor = room.creator_user_id,
             targets, false, reply_author, NULL)
           ELSE (named OR COALESCE('*' = ANY(targets), false)) AND
             chat.member_accepts_delivery(notification_level, actor = room.creator_user_id, named) END AS notified,
           type = 'agent' AND chat.member_accepts_delivery(notification_level, actor = room.creator_user_id, true) AS mentionable,
           type = 'agent' AND chat.message_wakes_agent(user_id, listen_mode, notification_level,
             room.kind, actor, sender_is_agent, actor = room.creator_user_id, NULL, false, NULL, NULL) AS listening
      FROM members m
  )
  SELECT jsonb_build_object(
    'directed', COALESCE(cardinality(targets),0) > 0 OR (reply_author IS NOT NULL AND reply_author <> actor),
    'everyone', COALESCE('*' = ANY(targets),false),
    'everyoneAccepted', COALESCE(bool_and(notified),true),
    'recipientIds', COALESCE(jsonb_agg(user_id ORDER BY user_id) FILTER (WHERE notified),'[]'),
    'activeIds', COALESCE(jsonb_agg(user_id ORDER BY user_id) FILTER (WHERE listening),'[]'),
    'agentIds', COALESCE(jsonb_agg(user_id ORDER BY user_id) FILTER (WHERE mentionable),'[]'),
    'blockedCount', count(*) FILTER (WHERE type = 'agent' AND NOT mentionable),
    'rawActiveCount', count(*) FILTER (WHERE type = 'agent' AND listen_mode = 'active')
  ) INTO result FROM audience;
  RETURN result;
END;
$$;
REVOKE ALL ON FUNCTION chat.preview_message_notifications(text,text[],text) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION chat.preview_message_notifications(text,text[],text) TO authenticated;

DROP FUNCTION chat_private.default_recipients(text,text,text,uuid[]);
DROP FUNCTION chat_private.file_comment_recipients(text,text,uuid[]);
DROP FUNCTION chat_private.annotation_file_items(jsonb);

DO $erase$
DECLARE
  proc constant regprocedure := 'identity.erase_account_references(text[])'::regprocedure;
  definition text := pg_get_functiondef(proc);
  added constant text := E'    UPDATE chat.workspace_items SET last_agent_editor=NULL WHERE last_agent_editor=ANY(p_ids);\n';
  acl aclitem[];
  permission record;
BEGIN
  IF (length(definition) - length(replace(definition, added, ''))) <> length(added) THEN
    RAISE EXCEPTION 'Unexpected body of %', proc;
  END IF;
  SELECT COALESCE(p.proacl, acldefault('f', p.proowner)) INTO acl FROM pg_proc p WHERE p.oid = proc;
  EXECUTE replace(definition, added, '');
  EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC, anon, authenticated, service_role', proc);
  FOR permission IN SELECT grantee, bool_or(is_grantable) AS grantable
      FROM aclexplode(acl) WHERE privilege_type = 'EXECUTE' GROUP BY grantee LOOP
    EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO %s%s', proc,
      CASE WHEN permission.grantee = 0 THEN 'PUBLIC' ELSE quote_ident(pg_get_userbyid(permission.grantee)) END,
      CASE WHEN permission.grantable THEN ' WITH GRANT OPTION' ELSE '' END);
  END LOOP;
END $erase$;
DROP TRIGGER workspace_items_last_agent_editor ON chat.workspace_items;
DROP FUNCTION chat.workspace_item_last_agent_editor();
ALTER TABLE chat.workspace_items DROP COLUMN last_agent_editor;
DELETE FROM gugu_install.releases WHERE version = '20261219140000_comment_default_recipients';
NOTIFY pgrst, 'reload schema';
COMMIT;
