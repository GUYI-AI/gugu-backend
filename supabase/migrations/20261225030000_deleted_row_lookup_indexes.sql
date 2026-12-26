-- Two foreign keys that act on delete had no index leading with their column, so each deleted row read the whole
-- referencing table.
--
-- chat.message_search_docs -> chat.messages (ON DELETE CASCADE): its primary key is (group_id, message_id). Deleting a
-- conversation cost (its messages) x (all stored documents). Account erasure deletes conversations in the transaction of
-- the Auth delete, which the Auth server cancels after its request deadline: the account stayed.
-- chat.file_transfer_uploads -> chat.file_blobs (ON DELETE SET NULL): every blob the collector or an upload settlement
-- removed read the whole table.
--
-- Plain builds (a partitioned table has no CREATE INDEX CONCURRENTLY). Each takes a SHARE lock until the installing
-- transaction commits: reads continue, writes wait. For messages that means sending, editing, retracting and deleting.
-- On a test host the search index built in about 0.3 s for 200,000 documents and 2 to 5 s (one cold run 12 s) for
-- 1,300,000. lock_timeout bounds only the wait for a lock. The uploads index comes first: an upload's own transaction
-- writes the uploads table before any message, so this order does not deadlock with it.
SET LOCAL lock_timeout = '5s';

CREATE INDEX IF NOT EXISTS file_transfer_uploads_blob_id_idx ON chat.file_transfer_uploads (blob_id) WHERE blob_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS message_search_docs_message_id_idx ON chat.message_search_docs (message_id);
