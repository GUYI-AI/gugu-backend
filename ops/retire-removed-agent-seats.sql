-- Run one copy at a time, each invocation in its own transaction. Stop at zero.
-- A busy line or a changed candidate aborts this step. Retry in a fresh transaction.
BEGIN;
SET LOCAL search_path = pg_catalog;
SET LOCAL lock_timeout = '50ms';
SET LOCAL statement_timeout = '500ms';
SET LOCAL idle_in_transaction_session_timeout = '1s';
DO $batch$
DECLARE target record;
BEGIN
    -- Pick without taking row locks. Retire topics before their source: deleting
    -- the source first would cascade to every topic seat on that line.
    SELECT m.user_id, m.chat_id INTO target
      FROM chat.chat_members m
      JOIN identity.users u ON u.id=m.user_id
      JOIN chat.chats c ON c.id=m.chat_id
     WHERE u.type='agent' AND u.removed_at IS NOT NULL AND c.kind IN ('group','topic')
     ORDER BY m.user_id, (c.kind='topic') DESC, m.chat_id
     LIMIT 1;
    IF NOT FOUND THEN
        RAISE NOTICE 'Retired 0 seats';
        RETURN;
    END IF;

    -- Same line lock as send and removal, before locking the single seat.
    PERFORM chat.lock_lines(ARRAY[target.chat_id]);
    PERFORM 1 FROM chat.chat_members m
      JOIN identity.users u ON u.id=m.user_id
      JOIN chat.chats c ON c.id=m.chat_id
     WHERE m.user_id=target.user_id AND m.chat_id=target.chat_id
       AND u.type='agent' AND u.removed_at IS NOT NULL AND c.kind IN ('group','topic')
       AND NOT EXISTS (SELECT FROM chat.chats t JOIN chat.chat_members child ON child.chat_id=t.id
                        WHERE t.kind='topic' AND t.source_chat_id=m.chat_id AND child.user_id=m.user_id)
     FOR UPDATE OF m;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'Removed agent seat changed. Retry the step.' USING ERRCODE='40001';
    END IF;

    INSERT INTO chat_private.removed_agent_rooms(user_id,chat_id)
        VALUES(target.user_id,target.chat_id) ON CONFLICT DO NOTHING;
    DELETE FROM chat.chat_members WHERE user_id=target.user_id AND chat_id=target.chat_id;
    RAISE NOTICE 'Retired 1 seat';
END $batch$;
COMMIT;
