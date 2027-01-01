-- Request rates. Every write a signed-in account sends to the Data API is counted against a per-endpoint rate, in the
-- one pre-request gate every request already passes. Nothing is refused yet: each tier's `enforce` is false.
--
-- identity.rate_tiers       the numbers. Changing a limit, or starting to refuse, is a change to a row here.
-- identity.rate_functions   the tier each function of an exposed schema declares, by name: identity.rate_limit().
--                           A function with no row, and every table write, is counted as 'default'.
-- identity.request_log      one row per counted request, kept for a minute or two.
-- identity.request_minutes  the log by account, endpoint and minute, kept 14 days (docs/request-rates.md).
SET LOCAL lock_timeout = '5s';

CREATE TABLE identity.rate_tiers (
    tier       text PRIMARY KEY,
    per_minute integer NOT NULL CHECK (per_minute > 0),
    burst      integer NOT NULL CHECK (burst > 0 AND burst <= per_minute),
    enforce    boolean NOT NULL DEFAULT false
);
INSERT INTO identity.rate_tiers (tier, per_minute, burst) VALUES ('default', 600, 200), ('send', 60, 30);

CREATE TABLE identity.rate_functions (
    function text PRIMARY KEY,
    tier     text NOT NULL REFERENCES identity.rate_tiers
);

-- @@@append-only - a counter row updated per request would stay locked until the request commits, so one account's calls
-- to one endpoint would run one after another. Appending never waits. The price: a request does not see the ones still
-- running beside it, so a limit can be passed by about as many requests as run at once.
CREATE UNLOGGED TABLE identity.request_log (
    account  uuid NOT NULL,
    endpoint text NOT NULL,
    at       timestamptz NOT NULL,
    refused  boolean NOT NULL
);
CREATE INDEX request_log_window ON identity.request_log (account, endpoint, at) WHERE NOT refused;

CREATE TABLE identity.request_minutes (
    account  uuid NOT NULL,
    endpoint text NOT NULL,
    minute   timestamptz NOT NULL,
    requests integer NOT NULL,
    refused  integer NOT NULL,
    PRIMARY KEY (account, endpoint, minute)
);
CREATE INDEX request_minutes_age ON identity.request_minutes (minute);

ALTER TABLE identity.rate_tiers ENABLE ROW LEVEL SECURITY;
ALTER TABLE identity.rate_functions ENABLE ROW LEVEL SECURITY;
ALTER TABLE identity.request_log ENABLE ROW LEVEL SECURITY;
ALTER TABLE identity.request_minutes ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON identity.rate_tiers, identity.rate_functions, identity.request_log, identity.request_minutes
    FROM PUBLIC, anon, authenticated, service_role;

-- Declares the tier of a function, in the migration that creates it: SELECT identity.rate_limit('chat.name', 'default');
CREATE FUNCTION identity.rate_limit(p_function text, p_tier text) RETURNS void
LANGUAGE plpgsql SET search_path TO ''
AS $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
        WHERE n.nspname || '.' || p.proname = p_function) THEN
        RAISE EXCEPTION 'identity.rate_limit: there is no function %', p_function;
    END IF;
    INSERT INTO identity.rate_functions (function, tier) VALUES (p_function, p_tier)
        ON CONFLICT (function) DO UPDATE SET tier = excluded.tier;
END $$;
REVOKE ALL ON FUNCTION identity.rate_limit(text, text) FROM PUBLIC, anon, authenticated, service_role;

-- The gate now writes, so it is VOLATILE. A read-only request (GET, or a call to a STABLE or IMMUTABLE function) cannot
-- write and is not counted; the anonymous and service keys name no account and are not counted either.
CREATE OR REPLACE FUNCTION identity.request_gate() RETURNS void
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path TO ''
AS $$
DECLARE
    actor uuid := auth.uid();
    path text := current_setting('request.path', true);
    moment timestamptz := pg_catalog.clock_timestamp();
    endpoint_name text;
    rule identity.rate_tiers;
    span record;
    oldest timestamptz;
    wait integer;
BEGIN
    -- No subject: the anonymous key and the service key.
    IF actor IS NULL THEN RETURN; END IF;
    -- PostgREST answers this as HTTP 401. The code is the one it uses for an expired token, which every released client
    -- already answers by renewing the token; the sign-in server then says why it will not renew it.
    IF NOT identity.account_session_is_valid(actor, auth.jwt() ->> 'session_id') THEN
        RAISE SQLSTATE 'PGRST' USING
            MESSAGE = '{"code":"PGRST303","message":"Sign-in is no longer valid","details":null,"hint":null}',
            DETAIL = '{"status":401,"headers":{}}';
    END IF;

    IF path IS NULL OR current_setting('transaction_read_only') = 'on' THEN RETURN; END IF;
    -- Counting must not fail a request: a fault here is logged and the request goes on.
    BEGIN
        -- 'chat/rpc/name' for a function, 'public/table' for a table write.
        endpoint_name := coalesce(nullif(current_setting('request.headers', true), '')::json ->> 'content-profile', 'public') || path;
        SELECT t.* INTO STRICT rule FROM identity.rate_tiers t WHERE t.tier = coalesce((SELECT f.tier
            FROM identity.rate_functions f WHERE f.function = pg_catalog.replace(endpoint_name, '/rpc/', '.')), 'default');
        -- Two sliding windows: `per_minute` in any minute, `burst` in the part of a minute that rate gives it.
        FOR span IN SELECT * FROM (VALUES (rule.burst, pg_catalog.make_interval(secs => 60.0 * rule.burst / rule.per_minute)),
            (rule.per_minute, interval '1 minute')) AS w(allowed, length)
        LOOP
            SELECT l.at INTO oldest FROM identity.request_log l
                WHERE l.account = actor AND l.endpoint = endpoint_name AND NOT l.refused AND l.at > moment - span.length
                ORDER BY l.at DESC OFFSET span.allowed - 1 LIMIT 1;
            IF FOUND THEN wait := greatest(wait, pg_catalog.ceil(extract(epoch FROM oldest + span.length - moment))); END IF;
        END LOOP;
        INSERT INTO identity.request_log VALUES (actor, endpoint_name, moment, wait IS NOT NULL);
    EXCEPTION WHEN OTHERS THEN
        RAISE WARNING 'request rate not counted: % %', SQLSTATE, SQLERRM;
        RETURN;
    END;

    IF wait IS NOT NULL AND rule.enforce THEN
        RAISE SQLSTATE 'PGRST' USING
            MESSAGE = pg_catalog.json_build_object('code', 'PT429', 'message', 'rate_limited',
                'details', pg_catalog.format('Retry after %s seconds', wait), 'hint', null)::text,
            DETAIL = pg_catalog.json_build_object('status', 429,
                'headers', pg_catalog.json_build_object('Retry-After', wait::text))::text;
    END IF;
END $$;
REVOKE ALL ON FUNCTION identity.request_gate() FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION identity.request_gate() TO anon, authenticated, service_role;

SELECT identity.rate_limit('chat.send_message_idempotent', 'send');
SELECT identity.rate_limit('chat.send_message_with_overlays', 'send');
-- Once, for the functions that were here before a tier had to be declared.
INSERT INTO identity.rate_functions (function, tier)
    SELECT DISTINCT n.nspname || '.' || p.proname, 'default'
    FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname IN ('public', 'identity', 'chat', 'moments', 'billing', 'graphql_public')
        AND p.prorettype NOT IN ('pg_catalog.trigger'::regtype, 'pg_catalog.event_trigger'::regtype)
        AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_depend d WHERE d.classid = 'pg_catalog.pg_proc'::regclass
            AND d.objid = p.oid AND d.deptype = 'e')
    ON CONFLICT DO NOTHING;

SELECT cron.schedule('request-rate-rollup', '* * * * *', $job$
WITH gone AS (
    DELETE FROM identity.request_log WHERE at < date_trunc('minute', now()) - interval '1 minute'
    RETURNING account, endpoint, at, refused
)
INSERT INTO identity.request_minutes AS m (account, endpoint, minute, requests, refused)
    SELECT account, endpoint, date_trunc('minute', at), count(*), count(*) FILTER (WHERE refused) FROM gone GROUP BY 1, 2, 3
    ON CONFLICT (account, endpoint, minute) DO UPDATE
        SET requests = m.requests + excluded.requests, refused = m.refused + excluded.refused;
DELETE FROM identity.request_minutes WHERE minute < now() - interval '14 days';
$job$);

NOTIFY pgrst, 'reload schema';
