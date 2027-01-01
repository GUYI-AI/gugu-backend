-- Rollback of 20270101002800_bot_pending_check.sql. Deploy the previous bot-api function first: the new one calls
-- chat.bot_api_pending. Only the stored answers are lost.
BEGIN;
SET LOCAL lock_timeout='5s';
SET LOCAL search_path = pg_catalog;
SELECT pg_advisory_xact_lock(hashtextextended('gugu:foundation-install:v1', 0));
DO $order$
BEGIN
    IF (SELECT max(version) FROM gugu_install.releases WHERE version <> 'foundation-v1')
        IS DISTINCT FROM '20270101002800_bot_pending_check' THEN
        RAISE EXCEPTION 'Rollback requires 20270101002800_bot_pending_check as the latest release';
    END IF;
END $order$;

DROP FUNCTION chat.bot_api_pending(bigint);
DELETE FROM identity.rate_functions WHERE function = 'chat.bot_api_pending';
ALTER TABLE identity.bot_tokens DROP COLUMN pending, DROP COLUMN pending_checked_at;
DELETE FROM gugu_install.releases WHERE version = '20270101002800_bot_pending_check';
NOTIFY pgrst, 'reload schema';
COMMIT;
