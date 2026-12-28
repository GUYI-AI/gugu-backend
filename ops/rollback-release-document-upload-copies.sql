-- Undo ops/release-document-upload-copies.sql for the copies whose bytes are still there. A copy that run released is put
-- back as it was: chat.file_storage_restore if chat.file_transfer_expire has expired it since (as a fresh upload of the
-- same bytes would), then its expires_at from before. Counted and left alone: a copy whose bytes the collector already
-- took (storage gone: they cannot come back) and a copy changed since (marked again by its uploader).
-- Window: the collector deletes a released copy's bytes as soon as nothing holds them, and for these blobs the only
-- holder is the upload receipt (7 days from the upload). That is the moment the bytes of a copy already in the
-- collector's queue would have gone without the release; a copy the release enqueued would have stayed. The backup
-- rows stay, marked rolled_back_at, as the record of both runs.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '120s';
-- Every writer of the inventory waits until this run commits, before it takes a row; readers carry on.
LOCK TABLE chat.file_transfer_storage, chat.file_transfer_storage_refs IN EXCLUSIVE MODE;

DROP TABLE IF EXISTS pg_temp.restore_targets;
CREATE TEMP TABLE restore_targets ON COMMIT DROP AS
  SELECT b.storage_id, b.chat_id, b.account_id, b.blob_id, b.expires_at_before, b.released_at,
         o.state AS storage_state, ref.expired_at IS NOT NULL AS expired,
         (ref.expires_at = b.released_at) AS untouched
    FROM chat_private.document_upload_copy_release_backup b
    JOIN chat.file_transfer_storage o ON o.id = b.storage_id
    LEFT JOIN chat.file_transfer_storage_refs ref
      ON ref.storage_id = b.storage_id AND ref.chat_id = b.chat_id AND ref.account_id = b.account_id
   WHERE b.rolled_back_at IS NULL;

DO $restore$
DECLARE t record;
BEGIN
  FOR t IN SELECT * FROM restore_targets WHERE untouched AND storage_state = 'ready' ORDER BY storage_id, chat_id, account_id LOOP
    IF t.expired THEN PERFORM chat.file_storage_restore(t.blob_id, t.chat_id); END IF;
    UPDATE chat.file_transfer_storage_refs SET expires_at = t.expires_at_before
     WHERE storage_id = t.storage_id AND chat_id = t.chat_id AND account_id = t.account_id;
  END LOOP;
END $restore$;

UPDATE chat_private.document_upload_copy_release_backup b SET rolled_back_at = clock_timestamp()
  FROM restore_targets t
 WHERE b.storage_id = t.storage_id AND b.chat_id = t.chat_id AND b.account_id = t.account_id AND b.released_at = t.released_at;

SELECT count(*) FILTER (WHERE untouched AND storage_state = 'ready') AS restored,
       count(*) FILTER (WHERE untouched AND storage_state = 'ready' AND expired) AS restored_after_expiry,
       count(*) FILTER (WHERE storage_state <> 'ready') AS bytes_already_collected,
       count(*) FILTER (WHERE untouched IS NOT TRUE AND storage_state = 'ready') AS changed_since_left_alone
  FROM restore_targets;
COMMIT;
