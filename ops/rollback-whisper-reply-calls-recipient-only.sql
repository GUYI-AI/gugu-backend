-- A reply sent as a whisper calls the author of the message it answers again. Calls already recorded stay as they are.
BEGIN;
SET LOCAL lock_timeout = '5s';
SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('gugu:foundation-install:v1', 0));
DO $order$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM gugu_install.releases WHERE version = '20261224030000_whisper_reply_calls_recipient_only')
       OR EXISTS (SELECT 1 FROM gugu_install.releases WHERE version <> 'foundation-v1' AND version > '20261224030000_whisper_reply_calls_recipient_only') THEN
        RAISE EXCEPTION '20261224030000_whisper_reply_calls_recipient_only rollback requires its release and no later release';
    END IF;
END $order$;

CREATE OR REPLACE FUNCTION chat.message_call_rows(p_message_ids text[]) RETURNS TABLE(message_id text, chat_id text, seq bigint, user_id text, reason text)
    LANGUAGE plpgsql STABLE SECURITY DEFINER
    SET search_path TO ''
    SET plan_cache_mode TO 'force_generic_plan'
    AS $$
BEGIN
  RETURN QUERY
    WITH m AS (
        SELECT m.id, m.chat_id, m.seq, m.sender_user_id, m.to_user_ids, m.is_whisper, m.reply_to_message_id, m.client_message_id
          FROM chat.messages m WHERE m.id = ANY (p_message_ids) AND m.deleted_at IS NULL
           AND (m.sender_user_id IS NOT NULL OR m.via_webhook IS NOT NULL)
           -- A held-delivery notice (the host saying an agent has not taken messages yet) is never public: it calls no one.
           AND NOT chat.is_pending_delivery(m.id, m.content_type, m.sender_user_id, m.client_message_id)
    ), people AS (
        SELECT DISTINCT ON (x.id, x.user_id) x.id, x.chat_id, x.seq, x.user_id, x.reason
          FROM (
            SELECT m.id, m.chat_id, m.seq, t.user_id, 'named' AS reason, 1 AS rank
              FROM m, unnest(m.to_user_ids) t(user_id) WHERE t.user_id <> '*'
            UNION ALL
            -- Treat the author as an implicit call only while the reply is eligible.
            SELECT m.id, m.chat_id, m.seq, t.user_id, 'reply', 2
              FROM m CROSS JOIN LATERAL (SELECT chat_private.reply_call_target(m.sender_user_id, chat.message_reply_routing_target(m.reply_to_message_id)) AS user_id) t
             WHERE m.reply_to_message_id IS NOT NULL AND t.user_id IS NOT NULL
               AND NOT (NOT m.is_whisper AND chat_private.is_turn_failure(m.client_message_id)
                        AND EXISTS (SELECT 1 FROM chat.chats c WHERE c.id = m.chat_id AND c.kind IN ('group', 'topic')))
            UNION ALL
            SELECT m.id, m.chat_id, m.seq, cm.user_id, 'peer', 3
              FROM m JOIN chat.chats c ON c.id = m.chat_id AND c.kind = 'dm'
              JOIN chat.active_members cm ON cm.chat_id = m.chat_id
          ) x
          JOIN m ON m.id = x.id
          JOIN identity.users u ON u.id = x.user_id AND u.type = 'human'
         WHERE x.user_id IS DISTINCT FROM m.sender_user_id
         ORDER BY x.id, x.user_id, x.rank
    )
    SELECT p.id, p.chat_id, p.seq, p.user_id, p.reason FROM people p
    UNION ALL
    SELECT m.id, m.chat_id, m.seq, '*', 'everyone' FROM m WHERE NOT m.is_whisper AND '*' = ANY (m.to_user_ids);
END;
$$;
REVOKE ALL ON FUNCTION chat.message_call_rows(text[]) FROM PUBLIC, anon, authenticated, service_role;

DELETE FROM gugu_install.releases WHERE version = '20261224030000_whisper_reply_calls_recipient_only';
COMMIT;
