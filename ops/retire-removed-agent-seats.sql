-- One committed batch per invocation. Stop at zero. Never run inside a release transaction.
-- Include all rooms of the selected identities, since leaving a group also leaves its topics.
BEGIN;
SET LOCAL lock_timeout = '1s';
SET LOCAL statement_timeout = '30s';
SET LOCAL search_path = pg_catalog;
DO $batch$
DECLARE agents text[]; removed integer;
BEGIN
    SELECT array_agg(id) INTO agents FROM (
        SELECT u.id FROM identity.users u WHERE u.type='agent' AND u.removed_at IS NOT NULL
          AND EXISTS (SELECT FROM chat.chat_members m JOIN chat.chats c ON c.id=m.chat_id
                      WHERE m.user_id=u.id AND c.kind IN ('group','topic'))
        ORDER BY u.id LIMIT 128
    ) picked;
    PERFORM chat.lock_lines(ARRAY(SELECT m.chat_id FROM chat.chat_members m
        JOIN chat.chats c ON c.id=m.chat_id
        WHERE m.user_id=ANY(agents) AND c.kind IN ('group','topic')));
    removed := chat_private.retire_removed_agent_seats(agents);
    RAISE NOTICE 'Retired % seats', removed;
END $batch$;
COMMIT;
