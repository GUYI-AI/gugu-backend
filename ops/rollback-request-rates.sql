-- Takes 20270101002400_request_rates back: nothing is counted, and the gate is the account check alone again. The counts
-- kept so far are deleted.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL search_path = pg_catalog;
SELECT pg_advisory_xact_lock(hashtextextended('gugu:foundation-install:v1', 0));
DO $order$
BEGIN
    IF (SELECT max(version) FROM gugu_install.releases WHERE version <> 'foundation-v1')
        IS DISTINCT FROM '20270101002400_request_rates' THEN
        RAISE EXCEPTION 'Rollback requires 20270101002400_request_rates as the latest release';
    END IF;
END $order$;

CREATE OR REPLACE FUNCTION identity.request_gate() RETURNS void
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path TO ''
AS $$
DECLARE actor uuid := auth.uid();
BEGIN
    -- No subject: the anonymous key and the service key.
    IF actor IS NULL OR identity.account_session_is_valid(actor, auth.jwt() ->> 'session_id') THEN RETURN; END IF;
    -- PostgREST answers this as HTTP 401. The code is the one it uses for an expired token, which every released client
    -- already answers by renewing the token; the sign-in server then says why it will not renew it.
    RAISE SQLSTATE 'PGRST' USING
        MESSAGE = '{"code":"PGRST303","message":"Sign-in is no longer valid","details":null,"hint":null}',
        DETAIL = '{"status":401,"headers":{}}';
END $$;
REVOKE ALL ON FUNCTION identity.request_gate() FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION identity.request_gate() TO anon, authenticated, service_role;

SELECT cron.unschedule('request-rate-rollup');
DROP FUNCTION identity.rate_limit(text, text);
DROP TABLE identity.request_minutes, identity.request_log, identity.rate_functions, identity.rate_tiers;

DELETE FROM gugu_install.releases WHERE version = '20270101002400_request_rates';
NOTIFY pgrst, 'reload schema';
COMMIT;
