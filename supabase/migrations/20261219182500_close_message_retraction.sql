-- Retraction is retired. The product has no way to retract a message, but a signed-in user could still set
-- chat.messages.retracted_at on their own messages straight through the API, and a retracted message keeps its words:
-- reply previews, history, search, inbox pulls, list previews and other readers that skip only deleted_at return them.
--
-- This closes the write paths and turns every retracted message into a deleted one, which those readers already skip.
-- Setting deleted_at runs the usual deletion triggers (the chat's last message, the deletion broadcast, a topic's
-- source), so a converted message reads exactly as a deleted one. Its words are not rewritten: an attachment's text is
-- fixed once sent (chat.messages_file_ref), and no reader shows a deleted message's words.
--
-- A retracted message must be deleted from now on (messages_retracted_is_deleted): a signed-in user may still insert
-- rows (table-level INSERT, messages_insert_member checks only deleted_at), and the check binds every role, so no
-- path can create a message that is retracted but not deleted. Revoking INSERT (retracted_at) alone would not do it
-- while the table-level grant stands.
--
-- The affected rows are copied first into chat_private.retracted_messages_backup, which no API role can read;
-- ops/rollback-close-message-retraction.sql restores them from it. The backup stays until the follow-up that removes
-- retraction from the code drops the retracted_at column, and is dropped there.

SET LOCAL lock_timeout = '5s';

REVOKE UPDATE (retracted_at) ON TABLE chat.messages FROM authenticated;

CREATE TABLE chat_private.retracted_messages_backup (
    id text PRIMARY KEY,
    content text,
    retracted_at timestamp with time zone NOT NULL,
    backed_up_at timestamp with time zone NOT NULL DEFAULT now()
);
REVOKE ALL ON TABLE chat_private.retracted_messages_backup FROM PUBLIC, anon, authenticated, service_role;

INSERT INTO chat_private.retracted_messages_backup (id, content, retracted_at)
SELECT m.id, m.content, m.retracted_at
  FROM chat.messages m
 WHERE m.retracted_at IS NOT NULL AND m.deleted_at IS NULL;

UPDATE chat.messages m
   SET deleted_at = m.retracted_at
  FROM chat_private.retracted_messages_backup b
 WHERE m.id = b.id AND m.deleted_at IS NULL;

-- The conversion above queues chat.messages' deferred triggers; ALTER TABLE refuses a table with pending trigger
-- events (20261201141000_chat_event_numbers), so they run first.
SET CONSTRAINTS ALL IMMEDIATE;
ALTER TABLE chat.messages ADD CONSTRAINT messages_retracted_is_deleted CHECK (retracted_at IS NULL OR deleted_at IS NOT NULL);
