-- Ledger rollback only: the dropped rows cannot be recovered. The next installation records the release again.
BEGIN;
SET LOCAL lock_timeout = '5s';
SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('gugu:foundation-install:v1', 0));
DO $order$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM gugu_install.releases WHERE version = '20261224040000_drop_replaced_rollback_tables')
       OR EXISTS (SELECT 1 FROM gugu_install.releases WHERE version <> 'foundation-v1' AND version > '20261224040000_drop_replaced_rollback_tables') THEN
        RAISE EXCEPTION '20261224040000_drop_replaced_rollback_tables rollback requires its release and no later release';
    END IF;
END $order$;
DELETE FROM gugu_install.releases WHERE version = '20261224040000_drop_replaced_rollback_tables';
COMMIT;
