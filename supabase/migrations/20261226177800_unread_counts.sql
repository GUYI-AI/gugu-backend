-- The unread number of a conversation. my_list says only where the unread starts; the number is read on its own, for
-- the rows on screen, so the list read still never walks a conversation's messages.
-- Rollback: ops/rollback-unread-counts.sql
SET LOCAL lock_timeout = '5s';

-- What is unread in one seat's main line, said once: the list takes the first of these (first_unread) and
-- unread_counts counts them. There is none until something newer than the read position is news to the viewer: another
-- member's public message (p_head, the conversation's list head) or a call (p_call_seq). A whisper the viewer only
-- sees, as the owner of an agent in it, is neither. Plain SQL with no SET and no SECURITY DEFINER, so the planner
-- inlines it into both and each keeps its own (chat_id, seq) range scan.
CREATE FUNCTION chat_private.unread_messages(p_chat text, p_viewer text, p_read bigint, p_head chat_private.list_heads, p_call_seq bigint)
    RETURNS SETOF chat.messages
    LANGUAGE sql STABLE
    AS $$
    SELECT m.* FROM chat.messages m
     WHERE GREATEST(CASE WHEN (p_head).latest_author = p_viewer THEN (p_head).previous_seq ELSE (p_head).latest_seq END,
             p_call_seq) > p_read
       AND m.chat_id = p_chat AND m.seq > p_read AND m.thread_root_id IS NULL AND m.deleted_at IS NULL
       AND NOT (m.deleted_for_user_ids @> pg_catalog.jsonb_build_array(p_viewer))
       AND (m.sender_user_id <> p_viewer OR m.via_webhook IS NOT NULL AND EXISTS (
         SELECT 1 FROM chat.message_calls w WHERE w.message_id = m.id AND w.user_id IN (p_viewer, '*')))
       AND NOT chat.is_pending_delivery(m.id, m.content_type, m.sender_user_id, m.client_message_id)
       AND chat.whisper_visible_to(m.is_whisper, m.sender_user_id, m.to_user_ids, p_viewer)
$$;
REVOKE ALL ON FUNCTION chat_private.unread_messages(text, text, bigint, chat_private.list_heads, bigint) FROM PUBLIC;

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
         SELECT m.id, m.seq FROM chat_private.unread_messages(s.chat_id, p_viewer, s.last_read_seq, h, f.latest_seq) m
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

-- Files sent together count as one, and 1000 or more unread sends answer 1000; clients show anything above 999 as an
-- ellipsis. A send holds at most ten rows (messages_send_group_shape), so the first 10000 rows are enough to tell.
CREATE FUNCTION chat.unread_counts(p_chat_ids text[]) RETURNS TABLE(chat_id text, unread integer)
    LANGUAGE plpgsql STABLE SECURITY DEFINER
    SET search_path TO ''
    AS $$
DECLARE viewer text := auth.uid()::text;
BEGIN
    IF viewer IS NULL OR NOT identity.user_is_live(viewer) THEN RAISE EXCEPTION 'Not authenticated' USING ERRCODE = '42501'; END IF;
    IF NOT hooks.principal_session_valid() THEN RAISE EXCEPTION 'Team session is not active' USING ERRCODE = '42501'; END IF;
    IF p_chat_ids IS NULL OR cardinality(p_chat_ids) > 200 THEN
        RAISE EXCEPTION 'unread_counts takes at most 200 conversation ids' USING ERRCODE = '22023';
    END IF;
    RETURN QUERY
      SELECT s.chat_id, n.unread
        FROM chat_private.list_seats_of(viewer, p_chat_ids) s
        LEFT JOIN chat_private.list_heads h ON h.chat_id = s.chat_id
        CROSS JOIN LATERAL chat_private.unread_call_facts(s.chat_id, viewer, s.last_read_seq) f
        CROSS JOIN LATERAL (
          SELECT LEAST(count(DISTINCT COALESCE(u.send_group_id::text, u.id)), 1000)::integer AS unread
            FROM (SELECT m.id, m.send_group_id
                    FROM chat_private.unread_messages(s.chat_id, viewer, s.last_read_seq, h, f.latest_seq) m
                   ORDER BY m.seq LIMIT 10000) u
        ) n;
END $$;
GRANT EXECUTE ON FUNCTION chat.unread_counts(text[]) TO authenticated;
NOTIFY pgrst, 'reload schema';
