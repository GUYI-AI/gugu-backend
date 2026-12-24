-- The frequent pg_cron jobs skip a run during a release instead of waiting for it.
--
-- Since 20261220060000 device-lease-sweep and device-presence-fanout take the install lock (gugu:foundation-install:v1)
-- shared before any table, and wait for it. A transaction waiting on a lock is still an open transaction, and
-- CREATE INDEX CONCURRENTLY waits for every transaction older than its snapshot. The installer holds the install lock
-- as a session lock across its whole run, including its concurrent index releases: CIC waited for the job's
-- transaction, the job waited for the installer's lock, and the deadlock check cancelled one of them (40P01: the CIC,
-- failing the release, or the job, a deadlock line in the deploy window).
--
-- Each job transaction now tries the lock instead (pg_try_advisory_xact_lock_shared): when a release or rollback holds
-- it, or waits for it, the sweep returns 0 and the drain returns, holding nothing and waiting for nothing. The next
-- run, 15 s or 1 s later, does the work: the sweep's expired leases are still expired, and the drain's queue rows are
-- deleted only after their device is fanned out, so a stopped run leaves them for the next, which fans that device out
-- again from its first agent: presence carries the current state, so a viewer told twice ends where it would have
-- anyway. The order 20261220060000 set stays: a job never touches a table before it holds the install lock.
-- Bodies are otherwise those of 20261220060000 (pg_get_functiondef at dev a573b046: sweep md5 59da9f5bb47f454b2ea1490593b4d1a1,
-- drain md5 7994fc0f4816436ba8bba79ee868c50b); CREATE OR REPLACE keeps owner and grants.
-- Rollback: ops/rollback-cron-jobs-skip-during-install.sql.
SET LOCAL lock_timeout = '5s';

DO $expect$
BEGIN
    IF pg_catalog.md5(pg_catalog.pg_get_functiondef('identity.sweep_device_leases(integer)'::regprocedure)) <> '59da9f5bb47f454b2ea1490593b4d1a1'
       OR pg_catalog.md5(pg_catalog.pg_get_functiondef('identity.drain_device_presence(integer,integer)'::regprocedure)) <> '7994fc0f4816436ba8bba79ee868c50b' THEN
        RAISE EXCEPTION 'sweep_device_leases or drain_device_presence is not the body this release replaces';
    END IF;
END $expect$;

CREATE OR REPLACE FUNCTION identity.sweep_device_leases(p_limit integer DEFAULT 1000)
 RETURNS integer
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'identity', 'chat', 'public', 'pg_catalog'
AS $function$
DECLARE
    v_flipped INTEGER := 0;
    v_reaped INTEGER := 0;
BEGIN
    IF p_limit IS NULL OR p_limit <= 0 THEN
        RAISE EXCEPTION 'sweep_device_leases requires a positive p_limit (got %)', p_limit;
    END IF;
    -- @@@after-install-lock - before any table, without waiting: during a release or rollback this run is skipped
    -- (see 20261220180000_cron_jobs_skip_during_install).
    IF NOT pg_catalog.pg_try_advisory_xact_lock_shared(pg_catalog.hashtextextended('gugu:foundation-install:v1', 0)) THEN
        RETURN 0;
    END IF;

    -- 一轮有界:一次机房级的租约集体过期(库重启、网络分区恢复)会让成千上万行同时到期,
    -- 而每一行都要触发一次 publish。宁可分几轮追上,也不要一条语句放出一场广播风暴。
    WITH expired AS (
        SELECT d.device_id
          FROM identity.gugu_devices d
         WHERE d.status = 'online'
           AND d.last_seen_at < now() - interval '2 minutes'   -- = DEVICE_ONLINE_STALE_MS
         ORDER BY d.last_seen_at
         LIMIT p_limit
         FOR UPDATE SKIP LOCKED
    )
    UPDATE identity.gugu_devices d
       SET status     = 'offline',
           updated_at = now()
      FROM expired e
     WHERE d.device_id = e.device_id;

    GET DIAGNOSTICS v_flipped = ROW_COUNT;

    -- Bounded like the flip above: a backlog drains over several runs.
    WITH stale AS MATERIALIZED (
        SELECT instance_id FROM identity.runtime_instances
         WHERE last_heartbeat_at < now() - interval '1 hour'
         LIMIT p_limit
         FOR UPDATE SKIP LOCKED
    )
    DELETE FROM identity.runtime_instances r
     USING stale
     WHERE r.instance_id = stale.instance_id;

    GET DIAGNOSTICS v_reaped = ROW_COUNT;

    IF v_reaped >= p_limit THEN
        RAISE WARNING 'sweep_device_leases hit its runtime instance bound (% rows); the remainder waits for the next run', p_limit;
    END IF;

    UPDATE identity.device_lease_sweeps
       SET last_run_at  = now(),
           last_flipped = v_flipped
     WHERE id;

    IF v_flipped >= p_limit THEN
        -- 撞到上限 = 还有没扫完的,下一轮继续。说出来,不要让「追不上」看起来像「扫干净了」。
        RAISE WARNING 'sweep_device_leases hit its per-run bound (% rows); the remainder waits for the next run', p_limit;
    END IF;

    RETURN v_flipped;
END;
$function$
;

CREATE OR REPLACE PROCEDURE identity.drain_device_presence(IN p_seconds integer DEFAULT 4, IN p_batch integer DEFAULT 50)
 LANGUAGE plpgsql
AS $procedure$
DECLARE
    started timestamptz := pg_catalog.clock_timestamp();
    v_device text;
    v_seen bigint[];
    v_agents text[];
    v_agent text;
    v_payload jsonb;
    i integer;
BEGIN
    IF p_seconds IS NULL OR p_seconds NOT BETWEEN 1 AND 60 OR p_batch IS NULL OR p_batch NOT BETWEEN 1 AND 1000 THEN
        RAISE EXCEPTION 'Invalid presence drain budget';
    END IF;
    LOOP
        EXIT WHEN pg_catalog.clock_timestamp() - started >= pg_catalog.make_interval(secs => p_seconds);
        -- @@@after-install-lock - each transaction of the drain, before any table, without waiting: during a release
        -- or rollback the run stops here and its queue rows wait for the next one (see 20261220180000).
        IF NOT pg_catalog.pg_try_advisory_xact_lock_shared(pg_catalog.hashtextextended('gugu:foundation-install:v1', 0)) THEN
            RETURN;
        END IF;
        SELECT q.device_id INTO v_device FROM identity.pending_device_presence q
         ORDER BY q.id LIMIT 1 FOR UPDATE SKIP LOCKED;
        EXIT WHEN NOT FOUND;
        SELECT array_agg(q.id) INTO v_seen FROM identity.pending_device_presence q WHERE q.device_id = v_device;
        SELECT coalesce(array_agg(u.id ORDER BY u.id), '{}') INTO v_agents
          FROM identity.users u WHERE u.device_id = v_device AND u.type = 'agent';
        i := 0;
        FOREACH v_agent IN ARRAY v_agents LOOP
            v_payload := identity.build_agent_presence_payload(v_agent);
            IF v_payload IS NOT NULL THEN
                PERFORM identity.fan_agent_presence_to_viewers(v_agent, v_payload);
            END IF;
            i := i + 1;
            IF i % p_batch = 0 THEN
                COMMIT;
                IF NOT pg_catalog.pg_try_advisory_xact_lock_shared(pg_catalog.hashtextextended('gugu:foundation-install:v1', 0)) THEN
                    RETURN;
                END IF;
            END IF;
        END LOOP;
        DELETE FROM identity.pending_device_presence q WHERE q.id = ANY (v_seen);
        COMMIT;
    END LOOP;
END $procedure$
;
