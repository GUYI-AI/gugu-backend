-- China edition: that a person agreed to the terms and said they are 18 or over, recorded by the server. The client kept
-- this in user_metadata, which the account itself can write and which carried the client's clock.
-- Only the account, the two versions and the time are kept. Erasing the account erases its rows.
-- Rollback: ops/rollback-terms-consent.sql
SET LOCAL lock_timeout = '5s';

CREATE TABLE IF NOT EXISTS identity.terms_consents (
    user_id text NOT NULL REFERENCES identity.users(id) ON DELETE CASCADE,
    terms_version text NOT NULL CHECK (char_length(terms_version) BETWEEN 1 AND 32),
    adult_statement_version text NOT NULL CHECK (char_length(adult_statement_version) BETWEEN 1 AND 32),
    agreed_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (user_id, terms_version, adult_statement_version)
);
COMMENT ON TABLE identity.terms_consents IS 'Who agreed to which terms and 18-or-over statement, and when. Written only by identity.record_terms_consent; never updated.';
ALTER TABLE identity.terms_consents ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE identity.terms_consents FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON TABLE identity.terms_consents TO authenticated, service_role;
DROP POLICY IF EXISTS terms_consents_read_own ON identity.terms_consents;
CREATE POLICY terms_consents_read_own ON identity.terms_consents FOR SELECT TO authenticated
    USING (user_id = (SELECT auth.uid())::text);

-- The account is the caller's own and the time is the server's: neither is a parameter. Agreeing again to the same pair
-- of versions writes nothing and answers the first time.
CREATE OR REPLACE FUNCTION identity.record_terms_consent(p_terms_version text, p_adult_statement_version text)
    RETURNS timestamptz
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $$
DECLARE
    v_user text := (SELECT auth.uid())::text;
    v_at timestamptz;
BEGIN
    IF NOT EXISTS (SELECT 1 FROM identity.users u WHERE u.id = v_user AND u.type = 'human') THEN
        RAISE EXCEPTION 'Sign in to agree to the terms' USING ERRCODE = '42501';
    END IF;
    INSERT INTO identity.terms_consents (user_id, terms_version, adult_statement_version)
    VALUES (v_user, p_terms_version, p_adult_statement_version)
    ON CONFLICT DO NOTHING;
    SELECT c.agreed_at INTO v_at FROM identity.terms_consents c
     WHERE c.user_id = v_user AND c.terms_version = p_terms_version
       AND c.adult_statement_version = p_adult_statement_version;
    RETURN v_at;
END;
$$;
REVOKE ALL ON FUNCTION identity.record_terms_consent(text, text) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION identity.record_terms_consent(text, text) TO authenticated;
NOTIFY pgrst, 'reload schema';
