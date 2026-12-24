-- A message that names no one goes to whom its default says, decided in one place for the insert and the composer's
-- preview (owner 2026-12-14): a reply to your own message inherits its recipients, as before; a comment on a file of
-- this conversation goes to the last agent that changed that file together with the agents listening actively.
--
-- Why the active agents are written out: a message with recipients is directed, and a directed message wakes only
-- whom it names (chat.message_wakes_agent). Naming only the file's agent would silence the active agents, so the
-- default names both. A file with no agent editor (or a comment on a computer's path) leaves the message undirected,
-- exactly as before. A reply keeps the reply rule and does not add file editors.
--
-- Who that agent is: a file keeps who last changed its content (updated_by), not who did before (20261203000000 dropped
-- the history). The owner's usual flow is "an agent writes, I edit, I comment", where updated_by is the owner, so a file
-- now also keeps the last agent that changed it (last_agent_editor). It is kept by a trigger because the writers do not
-- converge: six functions and the files service set updated_by, and some 27 inserts set created_by; the trigger reads the
-- editor's type only when the content changed.
--
-- The file is the annotation's `fileItemId` (the client writes it for a chat folder's file). The insert and the preview
-- both read the annotations themselves (chat_private.annotation_file_items): the composer sends the annotations it is
-- about to send, not ids it derived. BEFORE INSERT triggers fire by name, so the trigger that takes a send's bound
-- annotations is renamed messages_a_read_annotations: after the two locks (messages_a_lock_agent_devices stays first,
-- deviceRevisionLockOrder), before the default, so it fills NEW.annotations before the default is chosen.
--
-- Names: the reply trigger now chooses every default, so messages_a_own_reply_recipients / inherit_own_reply_recipients
-- become messages_a_recipient_default / apply_default_recipients. That name keeps its place in the firing order: after
-- messages_a_lock_line, before messages_a_recipient_membership (20261205210000).
-- Rollback: ops/rollback-comment-default-recipients.sql.
SET LOCAL lock_timeout = '5s';

-- ── the last agent that changed a file ────────────────────────────────────────────────────────────────────────────────
ALTER TABLE chat.workspace_items ADD COLUMN last_agent_editor text;
COMMENT ON COLUMN chat.workspace_items.last_agent_editor IS
  'The last agent that changed the content (made it, or wrote it as updated_by); NULL when no agent has. Kept by workspace_items_last_agent_editor.';

-- Reads updated_at as trg_workspace_items_updated_at left it: that trigger moves updated_at exactly when the content
-- changes, and BEFORE triggers fire by name, 'trg_…' before 'workspace_…'. The assertion below fails the release if
-- that trigger is gone or no longer a BEFORE UPDATE row trigger.
DO $order$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_trigger t WHERE t.tgrelid = 'chat.workspace_items'::regclass
                   AND t.tgname = 'trg_workspace_items_updated_at' AND NOT t.tgisinternal
                   AND t.tgtype & (1 | 2 | 16) = (1 | 2 | 16)) THEN
    RAISE EXCEPTION 'workspace_item_last_agent_editor needs trg_workspace_items_updated_at as a BEFORE UPDATE row trigger';
  END IF;
END $order$;
-- SECURITY DEFINER: every role that writes files (the document service too) fires it, and none of them reads identity.
CREATE FUNCTION chat.workspace_item_last_agent_editor() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  editor text := CASE WHEN TG_OP = 'INSERT' THEN COALESCE(NEW.updated_by, NEW.created_by)
                      WHEN NEW.updated_at IS DISTINCT FROM OLD.updated_at THEN NEW.updated_by END;
BEGIN
  IF editor IS NOT NULL AND EXISTS (SELECT 1 FROM identity.users u WHERE u.id = editor AND u.type = 'agent') THEN
    NEW.last_agent_editor := editor;
  END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION chat.workspace_item_last_agent_editor() FROM PUBLIC, anon, authenticated, service_role;
CREATE TRIGGER workspace_items_last_agent_editor BEFORE INSERT OR UPDATE ON chat.workspace_items
  FOR EACH ROW EXECUTE FUNCTION chat.workspace_item_last_agent_editor();

-- Files made before: the last editor if an agent, else the maker if an agent. Nothing members see changes, so they are
-- not told (that trigger is off for this one statement).
DO $backfill$
DECLARE filled bigint;
BEGIN
  ALTER TABLE chat.workspace_items DISABLE TRIGGER workspace_items_publish_account_revision;
  UPDATE chat.workspace_items w SET last_agent_editor = COALESCE(
      (SELECT u.id FROM identity.users u WHERE u.id = w.updated_by AND u.type = 'agent'),
      (SELECT u.id FROM identity.users u WHERE u.id = w.created_by AND u.type = 'agent'))
   WHERE EXISTS (SELECT 1 FROM identity.users u WHERE u.id IN (w.updated_by, w.created_by) AND u.type = 'agent');
  GET DIAGNOSTICS filled = ROW_COUNT;
  ALTER TABLE chat.workspace_items ENABLE TRIGGER workspace_items_publish_account_revision;
  RAISE NOTICE 'comment_default_recipients: % files have a last agent editor', filled;
END $backfill$;

-- An erased account leaves no editor behind: the line that clears updated_by clears this too.
DO $erase$
DECLARE
  proc constant regprocedure := 'identity.erase_account_references(text[])'::regprocedure;
  definition text := pg_get_functiondef(proc);
  old constant text := E'    UPDATE chat.workspace_items SET updated_by=NULL WHERE updated_by=ANY(p_ids);\n';
  acl aclitem[];
  permission record;
BEGIN
  IF (length(definition) - length(replace(definition, old, ''))) <> length(old) THEN
    RAISE EXCEPTION 'Unexpected body of %', proc;
  END IF;
  SELECT COALESCE(p.proacl, acldefault('f', p.proowner)) INTO acl FROM pg_proc p WHERE p.oid = proc;
  EXECUTE replace(definition, old, old || E'    UPDATE chat.workspace_items SET last_agent_editor=NULL WHERE last_agent_editor=ANY(p_ids);\n');
  -- The community DDL guard revokes client EXECUTE on replacement; restore the exact previous grants.
  EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC, anon, authenticated, service_role', proc);
  FOR permission IN SELECT grantee, bool_or(is_grantable) AS grantable
      FROM aclexplode(acl) WHERE privilege_type = 'EXECUTE' GROUP BY grantee LOOP
    EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO %s%s', proc,
      CASE WHEN permission.grantee = 0 THEN 'PUBLIC' ELSE quote_ident(pg_get_userbyid(permission.grantee)) END,
      CASE WHEN permission.grantable THEN ' WITH GRANT OPTION' ELSE '' END);
  END LOOP;
END $erase$;

-- A send's bound annotations reach the row before the default is chosen (see the header).
ALTER TRIGGER messages_take_annotations ON chat.messages RENAME TO messages_a_read_annotations;

-- The chat folder files the comments are on, NULL when none. Ids in either case.
CREATE FUNCTION chat_private.annotation_file_items(p_annotations jsonb)
RETURNS uuid[] LANGUAGE sql IMMUTABLE SET search_path = '' AS $$
  SELECT array_agg(DISTINCT (a.value->>'fileItemId')::uuid)
    FROM jsonb_array_elements(CASE WHEN jsonb_typeof(p_annotations) = 'array' THEN p_annotations ELSE '[]'::jsonb END) a
   WHERE a.value->>'fileItemId' ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$';
$$;
REVOKE ALL ON FUNCTION chat_private.annotation_file_items(jsonb) FROM PUBLIC, anon, authenticated, service_role;

-- A comment's default: each file's last agent editor (unless that is the sender), with the agents an unaddressed message
-- would wake. Only files of this conversation (a topic: of its
-- group), and only people addressable here. NULL when no file has such an agent: the message stays undirected.
CREATE FUNCTION chat_private.file_comment_recipients(p_chat text, p_sender text, p_file_items uuid[])
RETURNS text[] LANGUAGE sql STABLE SET search_path = '' AS $$
  WITH room AS (
    SELECT c.id, c.kind, c.source_chat_id, c.creator_user_id FROM chat.chats c
     WHERE c.id = p_chat AND c.kind IN ('group', 'topic') AND p_sender IS NOT NULL
  ), editors AS (
    SELECT e.user_id
      FROM room CROSS JOIN unnest(p_file_items) f(item_id)
      JOIN chat.workspace_items w ON w.id = f.item_id AND w.chat_id IN (room.id, room.source_chat_id)
     CROSS JOIN LATERAL (SELECT w.last_agent_editor AS user_id) e
     WHERE e.user_id <> p_sender AND chat.is_addressable_in(room.id, e.user_id)
  ), listening AS (
    SELECT m.user_id
      FROM room JOIN chat.active_members m ON m.chat_id = room.id
      JOIN identity.users u ON u.id = m.user_id AND u.type = 'agent'
     WHERE chat.message_wakes_agent(m.user_id, m.listen_mode, m.notification_level, room.kind, p_sender,
             EXISTS (SELECT 1 FROM identity.users s WHERE s.id = p_sender AND s.type = 'agent'),
             p_sender = room.creator_user_id, NULL, false, NULL, NULL)
  )
  SELECT array_agg(DISTINCT r.user_id ORDER BY r.user_id)
    FROM (SELECT user_id FROM editors UNION SELECT user_id FROM listening) r
   WHERE EXISTS (SELECT 1 FROM editors);
$$;
REVOKE ALL ON FUNCTION chat_private.file_comment_recipients(text,text,uuid[]) FROM PUBLIC, anon, authenticated, service_role;

-- Whom a message that names no one goes to: the one answer for the insert trigger and the preview.
CREATE FUNCTION chat_private.default_recipients(p_chat text, p_sender text, p_reply text, p_file_items uuid[])
RETURNS text[] LANGUAGE sql STABLE SET search_path = '' AS $$
  SELECT CASE
    WHEN p_reply IS NOT NULL THEN chat_private.own_reply_recipients(p_chat, p_sender, p_reply)
    WHEN COALESCE(cardinality(p_file_items), 0) > 0 THEN chat_private.file_comment_recipients(p_chat, p_sender, p_file_items)
  END;
$$;
REVOKE ALL ON FUNCTION chat_private.default_recipients(text,text,text,uuid[]) FROM PUBLIC, anon, authenticated, service_role;

CREATE FUNCTION chat.apply_default_recipients() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
BEGIN
  IF NOT NEW.is_whisper AND NEW.to_user_ids IS NULL THEN
    NEW.to_user_ids := chat_private.default_recipients(NEW.chat_id, NEW.sender_user_id, NEW.reply_to_message_id,
      chat_private.annotation_file_items(NEW.annotations));
  END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION chat.apply_default_recipients() FROM PUBLIC, anon, authenticated, service_role;
DROP TRIGGER messages_a_own_reply_recipients ON chat.messages;
DROP FUNCTION chat.inherit_own_reply_recipients();
CREATE TRIGGER messages_a_recipient_default BEFORE INSERT ON chat.messages
  FOR EACH ROW EXECUTE FUNCTION chat.apply_default_recipients();

-- 20261208183000's body; the parameter p_annotations (the annotations about to be sent) is new, and targets come from
-- chat_private.default_recipients over the same annotation_file_items the insert reads.
DROP FUNCTION chat.preview_message_notifications(text,text[],text);
CREATE FUNCTION chat.preview_message_notifications(p_chat_id text, p_to_user_ids text[] DEFAULT NULL, p_reply_to_message_id text DEFAULT NULL, p_annotations jsonb DEFAULT NULL)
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

  targets := COALESCE(p_to_user_ids, chat_private.default_recipients(room.id, actor, p_reply_to_message_id,
    chat_private.annotation_file_items(p_annotations)));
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
REVOKE ALL ON FUNCTION chat.preview_message_notifications(text,text[],text,jsonb) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION chat.preview_message_notifications(text,text[],text,jsonb) TO authenticated;
NOTIFY pgrst, 'reload schema';
