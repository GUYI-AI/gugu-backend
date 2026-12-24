-- Rollback of 20261219182500_close_message_retraction: the retracted messages it deleted are retracted-only again, and
-- signed-in users may set retracted_at on their own messages again. The backup it kept is dropped.
BEGIN;
SET LOCAL lock_timeout = '5s';
-- It ALTERs chat.messages, which refuses pending trigger events of writes earlier in the transaction.
SET CONSTRAINTS ALL IMMEDIATE;
SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('gugu:foundation-install:v1', 0));
DO $order$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM gugu_install.releases WHERE version = '20261219182500_close_message_retraction')
       OR EXISTS (SELECT 1 FROM gugu_install.releases WHERE version <> 'foundation-v1' AND version > '20261219182500_close_message_retraction') THEN
        RAISE EXCEPTION '20261219182500_close_message_retraction rollback requires its release and no later release';
    END IF;
END $order$;

-- The check goes first: the retracted messages it restores are retracted and not deleted again.
ALTER TABLE chat.messages DROP CONSTRAINT messages_retracted_is_deleted;

-- Only a message still deleted the way the release deleted it: one deleted since for another reason stays deleted.
UPDATE chat.messages m
   SET deleted_at = NULL
  FROM chat_private.retracted_messages_backup b
 WHERE m.id = b.id AND m.deleted_at = b.retracted_at AND m.retracted_at = b.retracted_at;

GRANT UPDATE (retracted_at) ON TABLE chat.messages TO authenticated;
DROP TABLE chat_private.retracted_messages_backup;
DELETE FROM gugu_install.releases WHERE version = '20261219182500_close_message_retraction';
NOTIFY pgrst, 'reload schema';
COMMIT;
