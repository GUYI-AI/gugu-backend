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
-- Only this release's triggers may be removed with their functions.
DO $dependencies$
BEGIN
  IF EXISTS (
    WITH expected(fn,rel,name) AS (VALUES
      ('managed_runtime.guard_reader_upload()'::regprocedure,'chat.file_upload_requests'::regclass,'managed_reader_upload'),
      ('managed_runtime.guard_device_message()'::regprocedure,'chat.messages'::regclass,'managed_device_message'),
      ('managed_runtime.guard_holder_settle()'::regprocedure,'chat.workspace_items'::regclass,'managed_holder_settle'),
      ('managed_runtime.guard_device_publication()'::regprocedure,'chat.workspace_items'::regclass,'managed_device_publication')
    )
    SELECT FROM pg_depend d
    LEFT JOIN pg_trigger t ON d.classid='pg_trigger'::regclass AND t.oid=d.objid
    WHERE d.refclassid='pg_proc'::regclass AND d.refobjid IN (SELECT fn FROM expected)
      AND NOT EXISTS (SELECT FROM expected e WHERE e.fn=d.refobjid AND e.rel=t.tgrelid AND e.name=t.tgname)
  ) THEN RAISE EXCEPTION 'Unexpected managed file trigger dependency'; END IF;
END $dependencies$;
DROP FUNCTION managed_runtime.guard_reader_upload(),
    managed_runtime.guard_device_message(),
    managed_runtime.guard_holder_settle(),
    managed_runtime.guard_device_publication() CASCADE;
DROP FUNCTION chat.file_storage_required(text,text),chat.my_device_group_files(uuid,integer),
    managed_runtime.pending_group_files(uuid),managed_runtime.file_caller(),
    managed_runtime.storage_required_here(text),managed_runtime.requires_storage(text);
DELETE FROM gugu_install.releases WHERE version='20261231160500_managed_group_files';
NOTIFY pgrst,'reload schema';
COMMIT;
