-- Restore the filter-then-limit delete.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL search_path = pg_catalog;
SELECT pg_advisory_xact_lock(hashtextextended('gugu:foundation-install:v1', 0));
DO $order$
BEGIN
    IF (SELECT max(version) FROM gugu_install.releases WHERE version <> 'foundation-v1')
        IS DISTINCT FROM '20261226189000_bound_cron_history_prune' THEN
        RAISE EXCEPTION 'Rollback requires 20261226189000_bound_cron_history_prune as the latest release';
    END IF;
END $order$;

CREATE OR REPLACE FUNCTION identity.prune_cron_run_details(p_limit integer DEFAULT 20000) RETURNS integer
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $$
DECLARE n integer;
BEGIN
    IF p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 100000 THEN
        RAISE EXCEPTION 'Invalid cron history prune limit';
    END IF;
    DELETE FROM cron.job_run_details d WHERE d.runid IN (
        SELECT o.runid FROM cron.job_run_details o
         WHERE o.end_time < pg_catalog.now() - interval '7 days'
         ORDER BY o.runid LIMIT p_limit);
    GET DIAGNOSTICS n = ROW_COUNT;
    RETURN n;
END $$;

DELETE FROM gugu_install.releases WHERE version = '20261226189000_bound_cron_history_prune';
COMMIT;
