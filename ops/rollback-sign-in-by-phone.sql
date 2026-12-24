BEGIN;
SET LOCAL lock_timeout = '5s';
SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('gugu:foundation-install:v1', 0));
DO $order$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM gugu_install.releases WHERE version = '20261225010000_sign_in_by_phone')
       OR EXISTS (SELECT 1 FROM gugu_install.releases WHERE version <> 'foundation-v1' AND version > '20261225010000_sign_in_by_phone') THEN
        RAISE EXCEPTION '20261225010000_sign_in_by_phone rollback requires its release and no later release';
    END IF;
END $order$;

DO $email$
DECLARE r record; definition text; confirmed constant text := 'account_deletion_private.sign_in_address(u) IS NOT NULL';
        address constant text := 'account_deletion_private.sign_in_address(u)';
BEGIN
    FOR r IN SELECT * FROM (VALUES
        ('account_deletion_private.legacy_flow_213000(text,uuid,uuid,uuid,text,text,text,uuid,text)', 3),
        ('account_deletion_private.operation_flow_233100(text,text,text,uuid,uuid,text,text,integer,uuid,uuid,text,text,uuid,uuid)', 1),
        ('account_deletion_private.operation_caller_is_current(uuid,uuid,text)', 1),
        ('account_deletion_private.device_preparation_prepare(uuid,text,uuid)', 1),
        ('account_deletion_private.device_preparation_read(uuid,uuid,uuid)', 1)
    ) AS patches(signature, expected)
    LOOP
        SELECT pg_get_functiondef(r.signature::regprocedure) INTO definition;
        -- The longer form holds the shorter one, so it is counted and replaced first.
        IF (length(definition) - length(replace(definition, confirmed, ''))) / length(confirmed) <> r.expected
           OR (length(replace(definition, confirmed, '')) - length(replace(replace(definition, confirmed, ''), address, ''))) / length(address) <> r.expected THEN
            RAISE EXCEPTION 'Unexpected successor: %', r.signature;
        END IF;
        EXECUTE replace(replace(definition, confirmed, 'u.email_confirmed_at IS NOT NULL'), address, 'lower(u.email)');
    END LOOP;
END $email$;

DROP FUNCTION account_deletion_private.sign_in_address(auth.users);

DELETE FROM gugu_install.releases WHERE version = '20261225010000_sign_in_by_phone';
COMMIT;
