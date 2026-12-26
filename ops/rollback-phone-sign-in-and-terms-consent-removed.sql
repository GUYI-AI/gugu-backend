-- Nothing to put back: this release only removes what two withdrawn releases left behind, and neither is part of this
-- source any more. Only the ledger row goes.
BEGIN;
SET LOCAL lock_timeout = '5s';
SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('gugu:foundation-install:v1', 0));
DO $order$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM gugu_install.releases WHERE version = '20261225081000_phone_sign_in_and_terms_consent_removed')
       OR EXISTS (SELECT 1 FROM gugu_install.releases WHERE version <> 'foundation-v1' AND version > '20261225081000_phone_sign_in_and_terms_consent_removed') THEN
        RAISE EXCEPTION '20261225081000_phone_sign_in_and_terms_consent_removed rollback requires its release and no later release';
    END IF;
END $order$;
DELETE FROM gugu_install.releases WHERE version = '20261225081000_phone_sign_in_and_terms_consent_removed';
COMMIT;
