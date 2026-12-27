-- Removing this index makes account erasure scan messages again. A drop needs a
-- brief exclusive lock on messages. Fail promptly if the table is busy.
BEGIN;
SET LOCAL lock_timeout = '200ms';
SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('gugu:foundation-install:v1', 0));
DO $order$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM gugu_install.releases WHERE version = '20261226177500_message_erasure_references')
       OR EXISTS (SELECT 1 FROM gugu_install.releases WHERE version <> 'foundation-v1' AND version > '20261226177500_message_erasure_references') THEN
        RAISE EXCEPTION '20261226177500_message_erasure_references rollback requires its release and no later release';
    END IF;
END $order$;

DROP INDEX chat.messages_erasure_refs_idx;

DELETE FROM gugu_install.releases WHERE version = '20261226177500_message_erasure_references';
COMMIT;
