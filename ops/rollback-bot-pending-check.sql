-- Rollback of 20270101002800_bot_pending_check.sql. Deploy the previous bot-api function first: the new one calls
-- chat.bot_api_pending. Only the stored answers are lost.
BEGIN;
SET LOCAL lock_timeout='5s';
DROP FUNCTION chat.bot_api_pending(bigint);
ALTER TABLE identity.bot_tokens DROP COLUMN pending, DROP COLUMN pending_checked_at;
NOTIFY pgrst, 'reload schema';
COMMIT;
