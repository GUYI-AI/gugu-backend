-- Reverses 20261225093000_document_lease_key. Deploy the previous functions first: the current ones read this key.
BEGIN;
SET LOCAL lock_timeout = '5s';
SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('gugu:foundation-install:v1', 0));
DO $order$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM gugu_install.releases WHERE version = '20261225093000_document_lease_key')
       OR EXISTS (SELECT 1 FROM gugu_install.releases WHERE version <> 'foundation-v1' AND version > '20261225093000_document_lease_key') THEN
        RAISE EXCEPTION '20261225093000_document_lease_key rollback requires its release and no later release';
    END IF;
END $order$;
DROP FUNCTION chat.legacy_document_lease_key();
DELETE FROM vault.secrets WHERE name = 'legacy_document_lease_key';
DELETE FROM gugu_install.releases WHERE version = '20261225093000_document_lease_key';
COMMIT;
