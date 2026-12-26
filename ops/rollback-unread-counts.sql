-- Rollback of 20261226177800_unread_counts.sql: unread_counts goes, and the list states what is unread by itself again.
-- Clients that ask for a number get "function not found" and keep their unread dot.
BEGIN;
SET LOCAL lock_timeout = '5s';
SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('gugu:foundation-install:v1', 0));
DO $order$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM gugu_install.releases WHERE version = '20261226177800_unread_counts')
       OR EXISTS (SELECT 1 FROM gugu_install.releases WHERE version <> 'foundation-v1' AND version > '20261226177800_unread_counts') THEN
        RAISE EXCEPTION '20261226177800_unread_counts rollback requires its release and no later release';
    END IF;
END $order$;

DROP FUNCTION chat.unread_counts(text[]);

CREATE OR REPLACE FUNCTION chat_private.list_details_of(p_viewer text, p_chat_ids text[]) RETURNS TABLE(chat_id text, last_read_seq bigint, version integer, first_unread_id text, first_unread_seq bigint, calls bigint, first_call_id text, first_call_seq bigint, latest_call jsonb)
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO ''
    AS $$
    SELECT s.chat_id, s.last_read_seq, s.version, unread.id, unread.seq,
           CASE WHEN unread.id IS NULL THEN 0::bigint ELSE f.calls END,
           first_m.id, first_m.seq,
           CASE WHEN last_m.id IS NULL THEN NULL ELSE jsonb_build_object('message_id', last_m.id, 'seq', last_m.seq,
               'chat_id', last_m.chat_id, 'created_at', last_m.created_at,
               'preview', CASE WHEN last_m.retracted_at IS NULL THEN chat.message_preview(last_m.content, last_m.content_type) ELSE '[Recalled]' END,
               'content_type', last_m.content_type, 'sender_user_id', last_m.sender_user_id, 'send_group_size', last_m.send_group_size, 'is_sticker', last_m.is_sticker AND last_m.content_type = 'attachment' AND last_m.retracted_at IS NULL) END
      FROM chat_private.list_seats_of(p_viewer, p_chat_ids) s
      LEFT JOIN chat_private.list_heads h ON h.chat_id = s.chat_id
      CROSS JOIN LATERAL chat_private.unread_call_facts(s.chat_id, p_viewer, s.last_read_seq) f
      LEFT JOIN LATERAL (
         SELECT m.id, m.seq FROM chat.messages m
          WHERE GREATEST(CASE WHEN h.latest_author = p_viewer THEN h.previous_seq ELSE h.latest_seq END, f.latest_seq) > s.last_read_seq
            AND m.chat_id = s.chat_id AND m.seq > s.last_read_seq AND m.thread_root_id IS NULL AND m.deleted_at IS NULL
            AND NOT (m.deleted_for_user_ids @> jsonb_build_array(p_viewer))
            AND (m.sender_user_id <> p_viewer OR m.via_webhook IS NOT NULL AND EXISTS (
              SELECT 1 FROM chat.message_calls w WHERE w.message_id = m.id AND w.user_id IN (p_viewer, '*')))
            AND NOT chat.is_pending_delivery(m.id, m.content_type, m.sender_user_id, m.client_message_id)
            AND chat.whisper_visible_to(m.is_whisper, m.sender_user_id, m.to_user_ids, p_viewer)
          ORDER BY m.seq, m.id LIMIT 1
      ) unread ON true
      -- By (chat_id, seq) per row, never a join the planner could turn into a scan of the message table.
      LEFT JOIN LATERAL (
         SELECT m.id, m.seq FROM chat.messages m
          WHERE unread.id IS NOT NULL AND m.chat_id = s.chat_id AND m.seq = f.first_call_seq ORDER BY m.id LIMIT 1
      ) first_m ON true
      LEFT JOIN LATERAL (
         SELECT m.* FROM chat.messages m
          WHERE unread.id IS NOT NULL AND m.chat_id = s.chat_id AND m.seq = f.latest_call_seq
            AND m.deleted_at IS NULL AND NOT (m.deleted_for_user_ids @> jsonb_build_array(p_viewer))
            AND chat.whisper_visible_to(m.is_whisper, m.sender_user_id, m.to_user_ids, p_viewer)
          LIMIT 1
      ) last_m ON true
$$;

DROP FUNCTION chat_private.unread_messages(text, text, bigint, chat_private.list_heads, bigint);

DELETE FROM gugu_install.releases WHERE version = '20261226177800_unread_counts';
NOTIFY pgrst, 'reload schema';
COMMIT;
