-- Rollback of 20261220350000_connection_settle_unknown.sql: drops identity.connection_settle_unknown. Settlements a
-- device already recorded stay, with the operation outcomes they wrote, in identity.connection_unknown_outcome_resolutions
-- (operator 'device:<id>'): they are records of what that device showed, like the operator's. Roll back clients that
-- call the function with it: they then stop at CONNECTION_OUTCOME_UNKNOWN for an operation reported unknown, as before.
-- The owner connection API scripts of this source name nine RPCs; after this rollback use the previous source's.
BEGIN;
SET LOCAL lock_timeout = '5s';
SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('gugu:foundation-install:v1', 0));
DO $order$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM gugu_install.releases WHERE version = '20261220350000_connection_settle_unknown')
       OR EXISTS (SELECT 1 FROM gugu_install.releases WHERE version <> 'foundation-v1' AND version > '20261220350000_connection_settle_unknown') THEN
        RAISE EXCEPTION '20261220350000_connection_settle_unknown rollback requires its release and no later release';
    END IF;
END $order$;
DROP FUNCTION identity.connection_settle_unknown(text,uuid,uuid,text);
DELETE FROM gugu_install.releases WHERE version = '20261220350000_connection_settle_unknown';
COMMIT;
