-- A search for a full address matches the account that signs in with it only once that address is verified. The accounts
-- an extension adds are its own answer. Rollback: ops/rollback-search-by-verified-email.sql
DO $patch$
DECLARE
    body text := pg_get_functiondef('identity.search_users(text)'::regprocedure);
    old text := $old$            OR (v_email AND (lower(u.email) = lower(v_q) OR u.id = ANY (v_also)))
$old$;
    new text := $new$            OR (v_email AND ((lower(u.email) = lower(v_q) AND u.id IN (SELECT a.id::text FROM auth.users a
                    WHERE lower(a.email) = lower(v_q) AND a.email_confirmed_at IS NOT NULL)) OR u.id = ANY (v_also)))
$new$;
BEGIN
    IF length(body) - length(replace(body, old, '')) <> length(old) THEN
        RAISE EXCEPTION 'search by verified email: identity.search_users(text) differs from what this release patches';
    END IF;
    EXECUTE replace(body, old, new);
END $patch$;

-- Replacing a function runs the API-close guard, so its grants are stated again.
REVOKE ALL ON FUNCTION identity.search_users(text) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION identity.search_users(text) TO authenticated;
