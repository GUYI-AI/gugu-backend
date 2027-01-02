-- Rollback of 20270101005300_file_saved_hook.sql: nothing is told that a file was saved. Deploy the attachments function
-- from before this release first, and roll an extension that replaced the hook back first.
BEGIN;
SET LOCAL lock_timeout = '5s';
SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('gugu:foundation-install:v1', 0));
DO $order$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM gugu_install.releases WHERE version = '20270101005300_file_saved_hook')
       OR EXISTS (SELECT 1 FROM gugu_install.releases WHERE version <> 'foundation-v1' AND version > '20270101005300_file_saved_hook') THEN
        RAISE EXCEPTION '20270101005300_file_saved_hook rollback requires its release and no later release';
    END IF;
END $order$;

DELETE FROM identity.rate_functions WHERE function = 'chat.file_saved';
DROP FUNCTION chat.file_saved(text, jsonb);
DROP FUNCTION hooks.file_saved(text, jsonb);
DELETE FROM gugu_install.releases WHERE version = '20270101005300_file_saved_hook';
NOTIFY pgrst, 'reload schema';
COMMIT;
