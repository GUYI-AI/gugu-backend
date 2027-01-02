-- Rollback of 20270101004200_bot_wake_hooks.sql. Roll the bot-api function back first. Registered routines are
-- forgotten; no message is lost: it waits until an offset confirms it.
BEGIN;
SET LOCAL lock_timeout = '5s';
SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('gugu:foundation-install:v1', 0));
DO $order$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM gugu_install.releases WHERE version = '20270101004200_bot_wake_hooks')
       OR EXISTS (SELECT 1 FROM gugu_install.releases WHERE version <> 'foundation-v1' AND version > '20270101004200_bot_wake_hooks') THEN
        RAISE EXCEPTION '20270101004200_bot_wake_hooks rollback requires its release and no later release';
    END IF;
END $order$;

DROP FUNCTION chat_private.push_bot_wake_hook() CASCADE; -- and its trigger
DROP FUNCTION chat_private.drop_bot_wake_hook() CASCADE; -- and its trigger
DROP FUNCTION chat.bot_api_wake_hook(text, text);
DROP TABLE chat.bot_wake_hooks;
DELETE FROM identity.rate_functions WHERE function = 'chat.bot_api_wake_hook';

DELETE FROM gugu_install.releases WHERE version = '20270101004200_bot_wake_hooks';
NOTIFY pgrst, 'reload schema';
COMMIT;
