-- Existing durable objects, message links and all historical local files stay intact.
BEGIN;
SET LOCAL lock_timeout='5s';
SET LOCAL search_path=pg_catalog;
SELECT pg_advisory_xact_lock(hashtextextended('gugu:foundation-install:v1',0));
DO $order$
BEGIN
    IF (SELECT max(version) FROM gugu_install.releases WHERE version<>'foundation-v1')
        IS DISTINCT FROM '20261231160500_managed_group_files' THEN
        RAISE EXCEPTION 'Rollback requires 20261231160500_managed_group_files as the latest release';
    END IF;
    IF EXISTS (SELECT 1 FROM chat.chats c WHERE c.kind='group'
                AND managed_runtime.requires_storage(c.id) IS DISTINCT FROM false) THEN
        RAISE EXCEPTION 'Disable the managed storage policy before rolling back';
    END IF;
END $order$;
DROP TRIGGER managed_reader_upload ON chat.file_upload_requests;
DROP TRIGGER managed_device_message ON chat.messages;
DROP TRIGGER managed_holder_settle ON chat.workspace_items;
DROP TRIGGER managed_device_publication ON chat.workspace_items;
DROP FUNCTION chat.file_storage_required(text,text),chat.my_device_group_files(uuid,integer),
    managed_runtime.guard_reader_upload(),managed_runtime.guard_device_message(),
    managed_runtime.guard_holder_settle(),managed_runtime.guard_device_publication(),
    managed_runtime.pending_group_files(uuid),managed_runtime.file_caller(),
    managed_runtime.storage_required_here(text),managed_runtime.requires_storage(text);
DELETE FROM gugu_install.releases WHERE version='20261231160500_managed_group_files';
NOTIFY pgrst,'reload schema';
COMMIT;
