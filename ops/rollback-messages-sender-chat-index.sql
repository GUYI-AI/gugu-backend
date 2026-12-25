-- Removes the index. Take 20261225090100_agent_rows_follow_conversations back first: it reads by this index.
-- Sends queue behind a waiting DROP INDEX: when the lock is not free this fails with 55P03 and changes nothing. Run it again.
BEGIN;
SET LOCAL lock_timeout = '200ms';
SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('gugu:foundation-install:v1', 0));
DO $order$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM gugu_install.releases WHERE version = '20261225090000_messages_sender_chat_index')
       OR EXISTS (SELECT 1 FROM gugu_install.releases WHERE version <> 'foundation-v1' AND version > '20261225090000_messages_sender_chat_index') THEN
        RAISE EXCEPTION '20261225090000_messages_sender_chat_index rollback requires its release and no later release';
    END IF;
END $order$;

DROP INDEX chat.messages_sender_chat_idx;

DELETE FROM gugu_install.releases WHERE version = '20261225090000_messages_sender_chat_index';
COMMIT;
