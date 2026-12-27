-- Rollback of 20261226178100_agent_waits.sql: restore chat.message_row and chat.publish_member_change, drop the waits,
-- their triggers and the clear function. Hosts keep writing the command results and chat notices they wrote before.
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
DROP FUNCTION identity.clear_agent_waits(text, text);
DROP FUNCTION chat_private.record_agent_wait(text, text, text);
DROP TABLE chat_private.agent_waits_predecessor;

-- What locks tables in use comes last and never queues for them: a lock is waited for 10 ms at most, a refusal lets all
-- go and tries again, and after a second the script ends with nothing changed (55P03); run it again.
-- CASCADE takes each trigger function's one trigger and nothing else; the functions are dropped this way because dropping
-- the trigger itself would lock the sign-in tables.
DO $locks$
DECLARE give_up timestamptz := pg_catalog.clock_timestamp() + interval '1 second';
BEGIN
    LOOP
        BEGIN
            SET LOCAL lock_timeout = '10ms';
            DROP FUNCTION chat_private.record_wait_of_undelivered_command() CASCADE;
            DROP FUNCTION chat_private.clear_agent_wait_on_receipt() CASCADE;
            DROP FUNCTION chat_private.clear_agent_waits_on_notice() CASCADE;
            DROP TABLE chat.message_agent_waits;
            EXIT;
        EXCEPTION WHEN lock_not_available THEN
            IF pg_catalog.clock_timestamp() >= give_up THEN RAISE; END IF;
        END;
        PERFORM pg_catalog.pg_sleep(0.03);
    END LOOP;
END $locks$;
-- The short wait was for that block only; SET LOCAL lasts as long as the transaction.
SET LOCAL lock_timeout = '5s';

DELETE FROM gugu_install.releases WHERE version = '20261226178100_agent_waits';
COMMIT;
