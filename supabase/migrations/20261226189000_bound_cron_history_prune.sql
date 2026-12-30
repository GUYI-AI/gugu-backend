-- job_run_details has no index on end_time. Choosing the expired rows by a
-- filter under LIMIT read the whole table whenever fewer than p_limit rows had
-- expired, which is every run once the backlog is gone. Take the oldest
-- finished rows first and delete the expired ones among them.
-- Rollback in ops/rollback-bound-cron-history-prune.sql.
SET LOCAL lock_timeout = '5s';
SET LOCAL search_path = pg_catalog;

CREATE OR REPLACE FUNCTION identity.prune_cron_run_details(p_limit integer DEFAULT 20000) RETURNS integer
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $$
DECLARE n integer;
BEGIN
    IF p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 100000 THEN
        RAISE EXCEPTION 'Invalid cron history prune limit';
    END IF;
    -- A run that never finished has no end_time and is kept, as before; it must
    -- not take a place among the p_limit rows looked at.
    DELETE FROM cron.job_run_details d WHERE d.runid IN (
        SELECT oldest.runid FROM (
            SELECT o.runid, o.end_time FROM cron.job_run_details o
             WHERE o.end_time IS NOT NULL
             ORDER BY o.runid LIMIT p_limit) oldest
         WHERE oldest.end_time < pg_catalog.now() - interval '7 days');
    GET DIAGNOSTICS n = ROW_COUNT;
    RETURN n;
END $$;
