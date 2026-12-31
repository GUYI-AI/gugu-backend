-- Takes 20261226189700_message_comment_recipients back. Messages already written keep their recipients.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL search_path = pg_catalog;
SELECT pg_advisory_xact_lock(hashtextextended('gugu:foundation-install:v1', 0));
DO $order$
BEGIN
    IF (SELECT max(version) FROM gugu_install.releases WHERE version <> 'foundation-v1')
        IS DISTINCT FROM '20261226189700_message_comment_recipients' THEN
        RAISE EXCEPTION 'Rollback requires 20261226189700_message_comment_recipients as the latest release';
    END IF;
END $order$;

CREATE OR REPLACE FUNCTION chat_private.annotation_file_items(p_annotations jsonb)
RETURNS uuid[] LANGUAGE sql IMMUTABLE SET search_path = '' AS $$
  SELECT array_agg(DISTINCT (a.value->>'fileItemId')::uuid)
    FROM jsonb_array_elements(CASE WHEN jsonb_typeof(p_annotations) = 'array' THEN p_annotations ELSE '[]'::jsonb END) a
   WHERE a.value->>'fileItemId' ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$';
$$;
REVOKE ALL ON FUNCTION chat_private.annotation_file_items(jsonb) FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION chat_private.file_comment_recipients(p_chat text, p_sender text, p_file_items uuid[])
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

DELETE FROM gugu_install.releases WHERE version = '20261226189700_message_comment_recipients';
COMMIT;
