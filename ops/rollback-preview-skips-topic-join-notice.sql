-- Takes 20261226189800_preview_skips_topic_join_notice back.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL search_path = pg_catalog;
SELECT pg_advisory_xact_lock(hashtextextended('gugu:foundation-install:v1', 0));
DO $order$
BEGIN
    IF (SELECT max(version) FROM gugu_install.releases WHERE version <> 'foundation-v1')
        IS DISTINCT FROM '20261226189800_preview_skips_topic_join_notice' THEN
        RAISE EXCEPTION 'Rollback requires 20261226189800_preview_skips_topic_join_notice as the latest release';
    END IF;
END $order$;

DO $patch$
DECLARE r record; def text;
BEGIN
    FOR r IN SELECT * FROM (VALUES
        ('chat.list_chat_previews(text[])'::regprocedure,
         $old$
          AND NOT chat_private.is_topic_join_notice(v.sender_user_id, v.client_message_id)$old$),
        ('chat.list_my_chats_as(text)'::regprocedure,
         $old$
                    AND NOT chat_private.is_topic_join_notice(m.sender_user_id, m.client_message_id)$old$)
    ) v(fn, old) LOOP
        def := pg_get_functiondef(r.fn);
        IF (length(def) - length(replace(def, r.old, ''))) / length(r.old) <> 1 THEN
            RAISE EXCEPTION 'Unexpected % definition', r.fn;
        END IF;
        EXECUTE replace(def, r.old, '');
    END LOOP;
END $patch$;

REVOKE ALL ON FUNCTION chat.list_chat_previews(text[]), chat.list_my_chats_as(text) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION chat.list_chat_previews(text[]), chat.list_my_chats_as(text) TO authenticated;
REVOKE ALL ON FUNCTION chat_private.is_topic_join_notice(text, text) FROM authenticated;
DELETE FROM gugu_install.releases WHERE version = '20261226189800_preview_skips_topic_join_notice';
COMMIT;
