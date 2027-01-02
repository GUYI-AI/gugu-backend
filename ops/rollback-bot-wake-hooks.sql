-- Undoes 20270101004200_bot_wake_hooks. Roll the bot-api function back first. Registered routines are forgotten; no
-- message is lost: it waits until an offset confirms it.
BEGIN;
SET LOCAL lock_timeout = '5s';
DROP FUNCTION chat_private.push_bot_wake_hook() CASCADE; -- and its trigger
DROP FUNCTION chat_private.drop_bot_wake_hook() CASCADE; -- and its trigger
DROP FUNCTION chat.bot_api_wake_hook(text, text);
DROP TABLE chat.bot_wake_hooks;
NOTIFY pgrst, 'reload schema';
COMMIT;
