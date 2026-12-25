-- Two releases were withdrawn from this source: 20261225010000_sign_in_by_phone and 20261225050000_terms_consent
-- (scripts/foundation.mjs keeps accepting their ledger rows). A database that installed them still carries what they
-- made; this takes it out. Anywhere else there is nothing to do.
-- It stops, changing nothing, where the database holds something other than what those releases left: a function body
-- that differs, or a consent somebody recorded.
-- Rollback: ops/rollback-phone-sign-in-and-terms-consent-removed.sql
SET LOCAL lock_timeout = '5s';

DO $phone$
DECLARE r record; definition text;
    confirmed constant text := 'account_deletion_private.sign_in_address(u) IS NOT NULL';
    address constant text := 'account_deletion_private.sign_in_address(u)';
BEGIN
    IF to_regprocedure('account_deletion_private.sign_in_address(auth.users)') IS NULL THEN RETURN; END IF;
    -- md5 of each body as the phone release left it.
    FOR r IN SELECT * FROM (VALUES
        ('account_deletion_private.legacy_flow_213000(text,uuid,uuid,uuid,text,text,text,uuid,text)', 'b9ac02dd5aae8e03e5040019eb0ac84f'),
        ('account_deletion_private.operation_flow_233100(text,text,text,uuid,uuid,text,text,integer,uuid,uuid,text,text,uuid,uuid)', '6326f9e2c458918fe1be078db0ce1f88'),
        ('account_deletion_private.operation_caller_is_current(uuid,uuid,text)', '1faa7f3c40418f90fb838cbc266bf138'),
        ('account_deletion_private.device_preparation_prepare(uuid,text,uuid)', 'b123f3cefdc931094cdaeded66d89194'),
        ('account_deletion_private.device_preparation_read(uuid,uuid,uuid)', '828775063740adb9202137ba8ca7cdbe')
    ) AS patched(signature, body)
    LOOP
        IF (SELECT md5(p.prosrc) FROM pg_proc p WHERE p.oid = r.signature::regprocedure) IS DISTINCT FROM r.body THEN
            RAISE EXCEPTION 'Unexpected successor: %', r.signature;
        END IF;
        SELECT pg_get_functiondef(r.signature::regprocedure) INTO definition;
        -- The longer form holds the shorter one, so it is replaced first.
        EXECUTE replace(replace(definition, confirmed, 'u.email_confirmed_at IS NOT NULL'), address, 'lower(u.email)');
    END LOOP;
    DROP FUNCTION account_deletion_private.sign_in_address(auth.users);
END $phone$;

DO $consent$
BEGIN
    IF to_regclass('identity.terms_consents') IS NULL THEN RETURN; END IF;
    LOCK TABLE identity.terms_consents IN ACCESS EXCLUSIVE MODE;
    IF EXISTS (SELECT 1 FROM identity.terms_consents) THEN
        RAISE EXCEPTION 'identity.terms_consents holds consents; they are not dropped';
    END IF;
    DROP FUNCTION identity.record_terms_consent(text, text);
    DROP TABLE identity.terms_consents;
    NOTIFY pgrst, 'reload schema';
END $consent$;
