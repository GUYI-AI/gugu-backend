-- One-time cleanup after 20261204190000_document_releases_upload_copy: the uploaded copies behind text documents made
-- before that release are released exactly as the release now does for new ones (expires_at = now; the collector kick
-- runs chat.file_transfer_expire every 10 minutes, 500 refs a run; the collector then takes the bytes once their only
-- holder, the 7-day upload receipt, lapses). Most of these blobs are already in the collector's queue and would go at
-- that moment anyway; the release takes them off the uploader's storage now and enqueues the ones nothing would. The
-- predicate is ops/count-document-upload-copies.sql's. Files, documents, messages and every other copy are not touched.
--
-- Run only after 20261204190000 is installed. Count first, read-only: ops/count-document-upload-copies.sql. Rehearse
-- with the same body ending in ROLLBACK instead of COMMIT; the final SELECT reports before and after. Undo with
-- ops/rollback-release-document-upload-copies.sql while the bytes are still there (see that file). A second run refuses
-- while an applied run is recorded, so the backup always describes one run.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '120s';
-- Every writer of the inventory waits until this run commits, before it takes a row; readers carry on.
LOCK TABLE chat.file_transfer_storage, chat.file_transfer_storage_refs IN EXCLUSIVE MODE;

DO $guard$
BEGIN
  -- Nested: the table may not exist yet, and the inner query is planned only when it does.
  IF to_regclass('chat_private.document_upload_copy_release_backup') IS NOT NULL THEN
    IF EXISTS (SELECT 1 FROM chat_private.document_upload_copy_release_backup WHERE rolled_back_at IS NULL) THEN
      RAISE EXCEPTION 'document_upload_copy_release_backup holds an applied run; roll it back or keep it before running again';
    END IF;
  END IF;
END $guard$;

-- The backup lives beside the other unexposed helpers; no API role can read or write it.
CREATE TABLE IF NOT EXISTS chat_private.document_upload_copy_release_backup (
  storage_id uuid NOT NULL,
  chat_id text NOT NULL,
  account_id text NOT NULL,
  blob_id uuid NOT NULL,
  expires_at_before timestamptz,
  released_at timestamptz NOT NULL,
  rolled_back_at timestamptz,
  PRIMARY KEY (storage_id, chat_id, account_id, released_at)
);
REVOKE ALL ON chat_private.document_upload_copy_release_backup FROM PUBLIC, anon, authenticated, service_role, gugu_files;

DROP TABLE IF EXISTS pg_temp.release_targets;
CREATE TEMP TABLE release_targets ON COMMIT DROP AS
  SELECT DISTINCT ref.storage_id, ref.chat_id, ref.account_id, ref.expires_at, o.blob_id, o.size_bytes
    FROM chat.file_transfer_storage_refs ref
    JOIN chat.file_transfer_storage o ON o.id = ref.storage_id
    JOIN chat.file_blob_uploads u ON u.blob_id = o.blob_id
    JOIN chat.workspace_items d ON d.id = u.item_id AND d.kind = 'document' AND chat.file_transfer_group(d.chat_id) = ref.chat_id
   WHERE ref.expired_at IS NULL AND o.state = 'ready'
     AND (ref.expires_at IS NULL OR ref.expires_at > now())
     AND NOT EXISTS (SELECT 1 FROM chat.workspace_items x WHERE x.blob_id = o.blob_id AND chat.file_transfer_group(x.chat_id) = ref.chat_id)
     AND NOT EXISTS (SELECT 1 FROM chat.messages m WHERE m.file_blob_id = o.blob_id AND chat.file_transfer_group(m.chat_id) = ref.chat_id);

WITH released AS (
  UPDATE chat.file_transfer_storage_refs ref SET expires_at = clock_timestamp()
    FROM release_targets t
   WHERE ref.storage_id = t.storage_id AND ref.chat_id = t.chat_id AND ref.account_id = t.account_id
     AND ref.expired_at IS NULL AND ref.expires_at IS NOT DISTINCT FROM t.expires_at
  RETURNING ref.storage_id, ref.chat_id, ref.account_id, t.blob_id, t.expires_at AS expires_at_before, ref.expires_at AS released_at
)
INSERT INTO chat_private.document_upload_copy_release_backup(storage_id, chat_id, account_id, blob_id, expires_at_before, released_at)
SELECT storage_id, chat_id, account_id, blob_id, expires_at_before, released_at FROM released;

-- Before and after, by the same predicate: `still_live` must be 0.
SELECT (SELECT count(*) FROM release_targets) AS copies_before,
       (SELECT pg_size_pretty(coalesce(sum(size_bytes), 0)) FROM release_targets) AS bytes_before,
       (SELECT count(*) FROM chat_private.document_upload_copy_release_backup WHERE rolled_back_at IS NULL) AS released,
       (SELECT count(*) FROM release_targets t JOIN chat.file_transfer_storage_refs ref
           ON ref.storage_id = t.storage_id AND ref.chat_id = t.chat_id AND ref.account_id = t.account_id
         WHERE ref.expired_at IS NULL AND (ref.expires_at IS NULL OR ref.expires_at > now())) AS still_live;
COMMIT;
