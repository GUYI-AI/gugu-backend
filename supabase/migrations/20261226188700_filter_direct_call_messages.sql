-- Only the implicit peer branch needs conversation membership. Preserve
-- the common visibility, blocking, reason priority and broadcast rules.
-- Rollback in ops/rollback-filter-direct-call-messages.sql.
SET LOCAL search_path = pg_catalog;
SET LOCAL lock_timeout = '5s';

DO $edit$
DECLARE
    target constant regprocedure := 'chat.message_call_rows(text[])'::regprocedure;
    def text := pg_get_functiondef(target);
    grants aclitem[] := (SELECT proacl FROM pg_proc WHERE oid = target);
    source_before constant text := $src$    ), people AS ($src$;
    source_after constant text := $src$    ), direct_messages AS MATERIALIZED (
        -- Filter to direct messages before expanding peers. A generic plan
        -- can otherwise read every seat in a group just to reject the room.
        SELECT m.id, m.chat_id, m.seq
          FROM m JOIN chat.chats c ON c.id = m.chat_id AND c.kind = 'dm'
    ), people AS ($src$;
    peers_before constant text := $peers$              FROM m JOIN chat.chats c ON c.id = m.chat_id AND c.kind = 'dm'
              JOIN chat.active_members cm ON cm.chat_id = m.chat_id$peers$;
    peers_after constant text := $peers$              FROM direct_messages m
              JOIN chat.active_members cm ON cm.chat_id = m.chat_id$peers$;
BEGIN
    IF length(def) - length(replace(def, source_before, '')) <> length(source_before)
       OR length(def) - length(replace(def, peers_before, '')) <> length(peers_before) THEN
        RAISE EXCEPTION 'Unexpected definition of %', target;
    END IF;
    EXECUTE replace(replace(def, peers_before, peers_after), source_before, source_after);
    IF (SELECT proacl FROM pg_proc WHERE oid = target) IS DISTINCT FROM grants THEN
        RAISE EXCEPTION 'Unexpected permission change on %', target;
    END IF;
END $edit$;
