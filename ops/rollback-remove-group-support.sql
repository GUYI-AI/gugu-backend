-- Ledger rollback only: the removed rows cannot be recovered. The next installation records the release again.
BEGIN;
SET LOCAL lock_timeout = '5s';
SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('gugu:foundation-install:v1', 0));
DO $order$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM gugu_install.releases WHERE version = '20261224110000_remove_group_support')
       OR EXISTS (SELECT 1 FROM gugu_install.releases WHERE version <> 'foundation-v1' AND version > '20261224110000_remove_group_support') THEN
        RAISE EXCEPTION '20261224110000_remove_group_support rollback requires its release and no later release';
    END IF;
END $order$;
DELETE FROM gugu_install.releases WHERE version = '20261224110000_remove_group_support';
COMMIT;
