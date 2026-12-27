-- Account deletion proves who is asking with a code sent to an address of theirs. An installation that turns Auth's phone
-- sign-in on has accounts made with a phone number and no email: for them that address is the number, and every check that
-- compared the email's digest compares the number's. An account made any other way keeps its email even once a number is
-- attached to it: attaching one takes only a session, so it must not take over the proof.
-- Rollback: ops/rollback-sign-in-by-phone.sql
SET LOCAL lock_timeout = '5s';

CREATE FUNCTION account_deletion_private.sign_in_address(u auth.users) RETURNS text
LANGUAGE sql STABLE SET search_path = '' AS $$
    -- app_metadata.provider is the provider of the account's earliest identity: what it was made with. Auth recomputes it
    -- from the identities (adding one later leaves the earliest first), and the user cannot write it.
    -- The placeholder server-login gives a phone account is not an address anyone reads.
    SELECT CASE
        WHEN u.raw_app_meta_data->>'provider' = 'phone' AND u.phone_confirmed_at IS NOT NULL AND u.phone <> '' THEN u.phone
        WHEN u.email_confirmed_at IS NOT NULL AND u.email NOT LIKE '%@machine.gugu.invalid' THEN lower(u.email)
        WHEN u.phone_confirmed_at IS NOT NULL AND u.phone <> '' THEN u.phone
    END
$$;
REVOKE ALL ON FUNCTION account_deletion_private.sign_in_address(auth.users) FROM PUBLIC, anon, authenticated, service_role;

-- "confirmed" and "the lowercased email" both become the address above; each function must hold exactly the expected number
-- of both, so a predecessor this was not written against is refused.
DO $phone$
DECLARE r record; definition text; confirmed constant text := 'u.email_confirmed_at IS NOT NULL'; lowered constant text := 'lower(u.email)';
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
        IF (length(definition) - length(replace(definition, confirmed, ''))) / length(confirmed) <> r.expected
           OR (length(definition) - length(replace(definition, lowered, ''))) / length(lowered) <> r.expected THEN
            RAISE EXCEPTION 'Unexpected predecessor: %', r.signature;
        END IF;
        EXECUTE replace(replace(definition, confirmed, 'account_deletion_private.sign_in_address(u) IS NOT NULL'),
                        lowered, 'account_deletion_private.sign_in_address(u)');
    END LOOP;
END $phone$;
