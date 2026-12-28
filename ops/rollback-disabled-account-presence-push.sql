-- Rollback of 20261226182500_disabled_account_presence_push.sql: disabling or enabling an account pushes nothing again,
-- and a window already open is told when the lease of the computer runs out.
BEGIN;
SET LOCAL lock_timeout = '5s';
SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('gugu:foundation-install:v1', 0));
DO $order$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM gugu_install.releases WHERE version = '20261226182500_disabled_account_presence_push')
       OR EXISTS (SELECT 1 FROM gugu_install.releases WHERE version <> 'foundation-v1' AND version > '20261226182500_disabled_account_presence_push') THEN
        RAISE EXCEPTION '20261226182500_disabled_account_presence_push rollback requires its release and no later release';
    END IF;
END $order$;

DELETE FROM gugu_install.releases WHERE version = '20261226182500_disabled_account_presence_push';

-- @@@auth-lock - as in the release: never queue for the sign-in table. CASCADE takes the function's one trigger with it
-- and locks auth.users alone.
DO $auth$
DECLARE give_up timestamptz := pg_catalog.clock_timestamp() + interval '1 second';
BEGIN
    LOOP
        BEGIN
            LOCK TABLE auth.users IN ACCESS EXCLUSIVE MODE NOWAIT;
            EXIT;
        EXCEPTION WHEN lock_not_available THEN
            IF pg_catalog.clock_timestamp() >= give_up THEN RAISE; END IF;
        END;
        PERFORM pg_catalog.pg_sleep(0.03);
    END LOOP;
END $auth$;
DROP FUNCTION identity.account_agents_presence_changed() CASCADE;
COMMIT;
