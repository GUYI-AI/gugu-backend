-- Takes 20270101005700_capabilities_for_service_role back from the ledger. The grant stays: most installations gave
-- the service role this right by default before the release, and what it opens is what anyone may ask.
BEGIN;
SET LOCAL lock_timeout = '5s';
SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('gugu:foundation-install:v1', 0));
DO $order$
BEGIN
    IF (SELECT max(version) FROM gugu_install.releases WHERE version <> 'foundation-v1')
        IS DISTINCT FROM '20270101005700_capabilities_for_service_role' THEN
        RAISE EXCEPTION 'Rollback requires 20270101005700_capabilities_for_service_role as the latest release';
    END IF;
END $order$;
DELETE FROM gugu_install.releases WHERE version = '20270101005700_capabilities_for_service_role';
COMMIT;
