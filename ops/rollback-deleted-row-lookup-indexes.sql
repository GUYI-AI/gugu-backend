-- Removes the two indexes. Deleting a message or a blob reads the whole referencing table again.
BEGIN;
SET LOCAL lock_timeout = '5s';
SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('gugu:foundation-install:v1', 0));
DO $order$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM gugu_install.releases WHERE version = '20261225030000_deleted_row_lookup_indexes')
       OR EXISTS (SELECT 1 FROM gugu_install.releases WHERE version <> 'foundation-v1' AND version > '20261225030000_deleted_row_lookup_indexes') THEN
        RAISE EXCEPTION '20261225030000_deleted_row_lookup_indexes rollback requires its release and no later release';
    END IF;
END $order$;

DROP INDEX chat.message_search_docs_message_id_idx;
DROP INDEX chat.file_transfer_uploads_blob_id_idx;

DELETE FROM gugu_install.releases WHERE version = '20261225030000_deleted_row_lookup_indexes';
COMMIT;
