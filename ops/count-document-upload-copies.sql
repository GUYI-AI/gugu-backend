-- Read-only: the uploaded copies behind text documents that ops/release-document-upload-copies.sql would release, with
-- the same predicate. A copy counts when its ref is live, its storage is ready, its blob is the upload a document was made
-- from in that ref's group, and no file or message in that group still points to the blob. Writes nothing; safe anywhere.
-- `queued`: the blob is already in the collector's queue (it goes once its 7-day upload receipt lapses); the rest are held
-- by nothing that would ever enqueue them.
BEGIN READ ONLY;
SET LOCAL statement_timeout = '120s';
WITH targets AS (
  SELECT DISTINCT ref.storage_id, ref.chat_id, ref.account_id, ref.expires_at, o.blob_id, o.size_bytes
    FROM chat.file_transfer_storage_refs ref
    JOIN chat.file_transfer_storage o ON o.id = ref.storage_id
    JOIN chat.file_blob_uploads u ON u.blob_id = o.blob_id
    JOIN chat.workspace_items d ON d.id = u.item_id AND d.kind = 'document' AND chat.file_transfer_group(d.chat_id) = ref.chat_id
   WHERE ref.expired_at IS NULL AND o.state = 'ready'
     AND (ref.expires_at IS NULL OR ref.expires_at > now())
     AND NOT EXISTS (SELECT 1 FROM chat.workspace_items x WHERE x.blob_id = o.blob_id AND chat.file_transfer_group(x.chat_id) = ref.chat_id)
     AND NOT EXISTS (SELECT 1 FROM chat.messages m WHERE m.file_blob_id = o.blob_id AND chat.file_transfer_group(m.chat_id) = ref.chat_id)
)
SELECT count(*) AS copies, count(DISTINCT blob_id) AS blobs, count(DISTINCT account_id) AS accounts,
       count(*) FILTER (WHERE expires_at IS NULL) AS kept, count(*) FILTER (WHERE expires_at IS NOT NULL) AS temporary,
       count(*) FILTER (WHERE EXISTS (SELECT 1 FROM chat.file_blob_gc g WHERE g.blob_id = targets.blob_id)) AS queued,
       pg_size_pretty(coalesce(sum(size_bytes), 0)) AS bytes
  FROM targets;
ROLLBACK;
