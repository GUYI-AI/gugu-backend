-- @@@topic-join-notice 20261226189400 left two reads that pick a chat's latest message from chat.messages themselves:
-- chat.list_chat_previews and the agent branch of chat.list_my_chats_as. Both skip the notice by the same predicate.
-- Rollback in ops/rollback-preview-skips-topic-join-notice.sql.
SET LOCAL lock_timeout = '5s';

DO $patch$
DECLARE r record; def text;
BEGIN
    FOR r IN SELECT * FROM (VALUES
        ('chat.list_chat_previews(text[])'::regprocedure,
         $old$AND NOT chat.is_pending_delivery(v.id, v.content_type, v.sender_user_id, v.client_message_id)
$old$,
         $new$AND NOT chat.is_pending_delivery(v.id, v.content_type, v.sender_user_id, v.client_message_id)
          AND NOT chat_private.is_topic_join_notice(v.sender_user_id, v.client_message_id)
$new$),
        ('chat.list_my_chats_as(text)'::regprocedure,
         $old$AND NOT chat_private.is_turn_failure(m.client_message_id)
$old$,
         $new$AND NOT chat_private.is_turn_failure(m.client_message_id)
                    AND NOT chat_private.is_topic_join_notice(m.sender_user_id, m.client_message_id)
$new$)
    ) v(fn, old, new) LOOP
        def := pg_get_functiondef(r.fn);
        IF (length(def) - length(replace(def, r.old, ''))) / length(r.old) <> 1 THEN
            RAISE EXCEPTION 'Unexpected % definition', r.fn;
        END IF;
        EXECUTE replace(def, r.old, r.new);
    END LOOP;
END $patch$;

REVOKE ALL ON FUNCTION chat.list_chat_previews(text[]), chat.list_my_chats_as(text) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION chat.list_chat_previews(text[]), chat.list_my_chats_as(text) TO authenticated;
-- list_chat_previews reads as its caller (the messages RLS), so the caller runs the predicate too.
GRANT EXECUTE ON FUNCTION chat_private.is_topic_join_notice(text, text) TO authenticated;
