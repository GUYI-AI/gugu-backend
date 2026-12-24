-- The two frequent pg_cron jobs take the install lock, shared, before any table.
--
-- device-lease-sweep (every 15 s) updates identity.gugu_devices, then identity.runtime_instances, then
-- identity.device_lease_sweeps. device-presence-fanout (every second) locks identity.pending_device_presence, then
-- reads identity.users, chat.chat_members, identity.agent_profiles, identity.agent_runtime_states and more while it
-- fans presence out. A release or an ops rollback changes tables one statement at a time, each statement taking ACCESS
-- EXCLUSIVE on its table until COMMIT, in its own order: a rollback that recreates
-- a policy on every row-secured table takes them in name order, identity.device_lease_sweeps before
-- identity.gugu_devices. A sweep that started between those two statements holds gugu_devices and waits for
-- device_lease_sweeps, which the rollback holds while it waits for gugu_devices: 40P01. The drain makes the same kind
-- of cycle with any rollback that locks a table it reads after its queue.
--
-- The installer (scripts/foundation.mjs) and the rollback of every release since 20261212200501 take the install lock
-- (gugu:foundation-install:v1) first, before any table. Each job transaction now takes it too, shared, before any table:
-- a job that starts during a release waits for its COMMIT holding nothing, and a release that starts during a job
-- waits for the job's transaction holding nothing. Jobs do not wait for each other (shared). The drain commits between
-- batches, so each of its transactions takes the lock again. Bodies are otherwise unchanged (pg_get_functiondef at dev
-- 3f86e623: sweep md5 79ed87f7c27c981942546b530b649dd4, drain md5 aadb037eb92208205f1cf1d95c485ce0); CREATE OR REPLACE
-- keeps owner and grants.
-- Rollback: ops/rollback-cron-jobs-after-install-lock.sql.
SET LOCAL lock_timeout = '5s';

DO $expect$
BEGIN
    IF pg_catalog.md5(pg_catalog.pg_get_functiondef('identity.sweep_device_leases(integer)'::regprocedure)) <> '79ed87f7c27c981942546b530b649dd4'
       OR pg_catalog.md5(pg_catalog.pg_get_functiondef('identity.drain_device_presence(integer,integer)'::regprocedure)) <> 'aadb037eb92208205f1cf1d95c485ce0' THEN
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
    -- @@@after-install-lock - before any table: see 20261220060000_cron_jobs_after_install_lock.
    PERFORM pg_catalog.pg_advisory_xact_lock_shared(pg_catalog.hashtextextended('gugu:foundation-install:v1', 0));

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
        -- @@@after-install-lock - each transaction of the drain, before any table: see 20261220060000.
        PERFORM pg_catalog.pg_advisory_xact_lock_shared(pg_catalog.hashtextextended('gugu:foundation-install:v1', 0));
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
                PERFORM pg_catalog.pg_advisory_xact_lock_shared(pg_catalog.hashtextextended('gugu:foundation-install:v1', 0));
            END IF;
        END LOOP;
        DELETE FROM identity.pending_device_presence q WHERE q.id = ANY (v_seen);
        COMMIT;
    END LOOP;
END $procedure$
;
