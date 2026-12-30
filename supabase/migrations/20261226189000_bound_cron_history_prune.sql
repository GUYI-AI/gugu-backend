-- job_run_details has no index on end_time. Choosing the expired rows by a
-- filter under LIMIT read the whole table whenever fewer than p_limit rows had
-- expired, which is every run once the backlog is gone. Run ids follow start
-- order, so walk them oldest first and stop at the first run started inside the
-- retention window: nothing after it has expired. A run stamped out of order
-- only waits until the one ahead of it ages out.
-- Rollback in ops/rollback-bound-cron-history-prune.sql.
SET LOCAL lock_timeout = '5s';
SET LOCAL search_path = pg_catalog;

CREATE OR REPLACE FUNCTION identity.prune_cron_run_details(p_limit integer DEFAULT 20000) RETURNS integer
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $$
DECLARE
    cutoff timestamptz := pg_catalog.now() - interval '7 days';
    expired bigint[] := '{}';
    r record;
    n integer;
BEGIN
    IF p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 100000 THEN
        RAISE EXCEPTION 'Invalid cron history prune limit';
    END IF;
    FOR r IN SELECT o.runid, o.start_time, o.end_time FROM cron.job_run_details o ORDER BY o.runid LOOP
        EXIT WHEN r.start_time >= cutoff;
        -- A run that never finished has no end_time and is kept, as before.
        IF r.end_time < cutoff THEN
            expired := expired || r.runid;
            EXIT WHEN pg_catalog.cardinality(expired) >= p_limit;
        END IF;
    END LOOP;
    DELETE FROM cron.job_run_details d WHERE d.runid = ANY (expired);
    GET DIAGNOSTICS n = ROW_COUNT;
    RETURN n;
END $$;
