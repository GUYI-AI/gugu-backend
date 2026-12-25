-- Stops recording. The table and what it holds stay: they are the record that people agreed. Applying the release again
-- picks them up.
BEGIN;
SET LOCAL lock_timeout = '5s';
SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('gugu:foundation-install:v1', 0));
DO $order$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM gugu_install.releases WHERE version = '20261225050000_terms_consent')
       OR EXISTS (SELECT 1 FROM gugu_install.releases WHERE version <> 'foundation-v1' AND version > '20261225050000_terms_consent') THEN
        RAISE EXCEPTION '20261225050000_terms_consent rollback requires its release and no later release';
    END IF;
END $order$;

DROP FUNCTION identity.record_terms_consent(text, text);

DELETE FROM gugu_install.releases WHERE version = '20261225050000_terms_consent';
NOTIFY pgrst, 'reload schema';
COMMIT;
