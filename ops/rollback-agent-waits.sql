-- Rollback of 20261226178100_agent_waits.sql: restore chat.message_row, drop the waits, their triggers and the clear
-- function. Hosts keep writing the command results and chat notices they wrote before.
BEGIN;
SET LOCAL lock_timeout = '5s';
SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('gugu:foundation-install:v1', 0));
DO $order$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM gugu_install.releases WHERE version = '20261226178100_agent_waits')
       OR EXISTS (SELECT 1 FROM gugu_install.releases WHERE version <> 'foundation-v1' AND version > '20261226178100_agent_waits') THEN
        RAISE EXCEPTION '20261226178100_agent_waits rollback requires its release and no later release';
    END IF;
END $order$;

DO $rollback$
DECLARE saved record;
BEGIN
    FOR saved IN SELECT definition FROM chat_private.agent_waits_predecessor LOOP
        EXECUTE saved.definition;
    END LOOP;
END $rollback$;
-- CASCADE takes each trigger function's one trigger and nothing else. No DROP TRIGGER: it would lock the sign-in tables.
DROP FUNCTION chat_private.record_wait_of_undelivered_command() CASCADE;
DROP FUNCTION chat_private.clear_agent_wait_on_read() CASCADE;
DROP FUNCTION chat_private.clear_agent_waits_on_notice() CASCADE;
DROP FUNCTION identity.clear_agent_waits(text, text);
DROP FUNCTION chat_private.record_agent_wait(text, text, text);
DROP TABLE chat.message_agent_waits;
DROP TABLE chat_private.agent_waits_predecessor;
DELETE FROM gugu_install.releases WHERE version = '20261226178100_agent_waits';
COMMIT;
