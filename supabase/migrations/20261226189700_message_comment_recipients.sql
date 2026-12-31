-- @@@message-comment-recipients A comment on somebody's message that names no one goes to that message's author with the
-- agents listening actively, as a comment on a file goes to the file's last agent editor with them (20261219140000).
-- Before, it named no one. One default for both, so the two functions there gain the second kind of target: the ids
-- they pass around are now those of what is commented on, a chat folder file or a message (both uuids).
-- The message is the annotation's source (`source.kind = 'chat'`, `source.messageId`), which the client already writes.
-- Rollback: ops/rollback-message-comment-recipients.sql.
SET LOCAL lock_timeout = '5s';

CREATE OR REPLACE FUNCTION chat_private.annotation_file_items(p_annotations jsonb)
RETURNS uuid[] LANGUAGE sql IMMUTABLE SET search_path = '' AS $$
  SELECT array_agg(DISTINCT t.id::uuid)
    FROM jsonb_array_elements(CASE WHEN jsonb_typeof(p_annotations) = 'array' THEN p_annotations ELSE '[]'::jsonb END) a
   CROSS JOIN LATERAL (VALUES (a.value->>'fileItemId'),
     (CASE WHEN a.value->'source'->>'kind' = 'chat' THEN a.value->'source'->>'messageId' END)) t(id)
   WHERE t.id ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$';
$$;
REVOKE ALL ON FUNCTION chat_private.annotation_file_items(jsonb) FROM PUBLIC, anon, authenticated, service_role;

-- A comment's default: each commented file's last agent editor and each commented message's author (never the sender),
-- with the agents an unaddressed message would wake. Only files and messages of this conversation (a topic: also of its
-- group), and only people addressable here. NULL when that finds nobody: the message stays undirected.
CREATE OR REPLACE FUNCTION chat_private.file_comment_recipients(p_chat text, p_sender text, p_file_items uuid[])
RETURNS text[] LANGUAGE sql STABLE SET search_path = '' AS $$
  WITH room AS (
    SELECT c.id, c.kind, c.source_chat_id, c.creator_user_id FROM chat.chats c
     WHERE c.id = p_chat AND c.kind IN ('group', 'topic') AND p_sender IS NOT NULL
  ), targets AS (
    SELECT e.user_id
      FROM room CROSS JOIN unnest(p_file_items) f(item_id)
     CROSS JOIN LATERAL (
       SELECT w.last_agent_editor AS user_id FROM chat.workspace_items w
        WHERE w.id = f.item_id AND w.chat_id IN (room.id, room.source_chat_id)
       UNION ALL
       SELECT m.sender_user_id FROM chat.messages m
        WHERE m.id = f.item_id::text AND m.chat_id IN (room.id, room.source_chat_id) AND NOT m.is_whisper
          -- Deleted, or before the sender's history begins: not theirs to comment on, and its author not theirs to learn.
          AND chat.can_read_message(m.id, p_sender)
     ) e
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
    FROM (SELECT user_id FROM targets UNION SELECT user_id FROM listening) r
   WHERE EXISTS (SELECT 1 FROM targets);
$$;
REVOKE ALL ON FUNCTION chat_private.file_comment_recipients(text,text,uuid[]) FROM PUBLIC, anon, authenticated, service_role;
