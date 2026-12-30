-- Revert only after hosts stop supplying the optional start phase.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL search_path = pg_catalog;
SELECT pg_advisory_xact_lock(hashtextextended('gugu:foundation-install:v1', 0));
DO $order$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM gugu_install.releases WHERE version = '20261226188500_agent_start_phase')
       OR EXISTS (SELECT 1 FROM gugu_install.releases WHERE version <> 'foundation-v1' AND version > '20261226188500_agent_start_phase') THEN
        RAISE EXCEPTION '20261226188500_agent_start_phase rollback requires its release and no later release';
    END IF;
END $order$;

-- Each edit must match exactly once. Keep the existing checks, visibility rules and caller validation.
DO $edit$
DECLARE
    fn regprocedure;
    def text;
    part record;
BEGIN
    FOR fn IN SELECT unnest(ARRAY[
        'identity.broadcast_agent_presence_from_runtime()'::regprocedure,
        'identity.build_agent_presence_payload(text)'::regprocedure,
        'identity.get_agent_presence_batch(text[])'::regprocedure,
        'identity.agent_presence_reach(jsonb)'::regprocedure
    ]) LOOP
        def := pg_get_functiondef(fn);
        FOR part IN SELECT * FROM (VALUES
            ('identity.broadcast_agent_presence_from_runtime'::regproc,
             'AND NEW.agent_status_detail IS NOT DISTINCT FROM OLD.agent_status_detail
       AND NEW.agent_start_phase IS NOT DISTINCT FROM OLD.agent_start_phase',
             'AND NEW.agent_status_detail IS NOT DISTINCT FROM OLD.agent_status_detail'),
            ('identity.build_agent_presence_payload'::regproc,
             '''agent_status_detail'',  r.agent_status_detail,
            ''agent_start_phase'',    r.agent_start_phase,',
             '''agent_status_detail'',  r.agent_status_detail,'),
            ('identity.get_agent_presence_batch'::regproc,
             '''agent_status_detail'',  r.agent_status_detail,
            ''agent_start_phase'',    r.agent_start_phase,',
             '''agent_status_detail'',  r.agent_status_detail,'),
            ('identity.agent_presence_reach'::regproc,
             '"agent_status_detail": null, "agent_start_phase": null}',
             '"agent_status_detail": null}')
        ) edits(target, old_sql, new_sql) WHERE target::oid = fn::oid LOOP
            IF length(def) - length(replace(def, part.old_sql, '')) <> length(part.old_sql) THEN
                RAISE EXCEPTION 'Unexpected definition of % at %', fn, part.old_sql;
            END IF;
            def := replace(def, part.old_sql, part.new_sql);
        END LOOP;
        EXECUTE def;
    END LOOP;
END $edit$;

-- State both signatures explicitly so callers can be checked before the transaction runs.
DROP FUNCTION identity.set_agent_runtime_state(
    text, text, text, text, text, text, integer, timestamptz, text, text[],
    timestamptz, text, text, text, timestamptz, text, text
);
CREATE FUNCTION identity.set_agent_runtime_state(
    p_agent_user_id text,
    p_runtime_status text DEFAULT NULL::text,
    p_activity_status text DEFAULT 'idle'::text,
    p_runtime_kind text DEFAULT NULL::text,
    p_runtime_label text DEFAULT NULL::text,
    p_window_title text DEFAULT NULL::text,
    p_pid integer DEFAULT NULL::integer,
    p_last_seen_at timestamp with time zone DEFAULT NULL::timestamp with time zone,
    p_recent_tool_type text DEFAULT NULL::text,
    p_recent_actions text[] DEFAULT NULL::text[],
    p_last_action_at timestamp with time zone DEFAULT NULL::timestamp with time zone,
    p_active_chat_id text DEFAULT NULL::text,
    p_agent_status text DEFAULT NULL::text,
    p_agent_status_detail text DEFAULT NULL::text,
    p_last_interacted_at timestamp with time zone DEFAULT NULL::timestamp with time zone,
    p_model_name text DEFAULT NULL::text
) RETURNS identity.agent_runtime_states
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'identity', 'public', 'pg_catalog'
    AS $$
DECLARE
    v_row identity.agent_runtime_states;
BEGIN
    IF NOT identity.can_write_agent_runtime_state(p_agent_user_id) THEN
        RAISE EXCEPTION 'Agent runtime state is not writable by current user';
    END IF;

    INSERT INTO identity.agent_runtime_states (
        agent_user_id, owner_user_id, runtime_status, activity_status, runtime_kind,
        runtime_label, window_title, pid, last_seen_at, recent_tool_type, recent_actions,
        last_action_at, active_chat_id, agent_status, agent_status_detail, last_interacted_at,
        model_name
    )
    VALUES (
        p_agent_user_id,
        (SELECT auth.uid()::text),
        'offline',
        COALESCE(p_activity_status, 'idle'),
        p_runtime_kind, p_runtime_label, p_window_title, p_pid,
        COALESCE(p_last_seen_at, now()),
        p_recent_tool_type, p_recent_actions, p_last_action_at,
        CASE WHEN COALESCE(p_activity_status, 'idle') = 'running' THEN p_active_chat_id ELSE NULL END,
        p_agent_status, p_agent_status_detail, p_last_interacted_at,
        NULLIF(btrim(p_model_name), '')
    )
    ON CONFLICT (agent_user_id) DO UPDATE
    SET activity_status = EXCLUDED.activity_status,
        runtime_kind = EXCLUDED.runtime_kind,
        runtime_label = EXCLUDED.runtime_label,
        window_title = EXCLUDED.window_title,
        pid = EXCLUDED.pid,
        last_seen_at = EXCLUDED.last_seen_at,
        recent_tool_type = COALESCE(EXCLUDED.recent_tool_type, agent_runtime_states.recent_tool_type),
        recent_actions = COALESCE(EXCLUDED.recent_actions, agent_runtime_states.recent_actions),
        last_action_at = COALESCE(EXCLUDED.last_action_at, agent_runtime_states.last_action_at),
        -- 不说就不变:只有会话真的有了动静(开工、停下、等人、出错)宿主才带这一格,别的写(心跳、上下线)不带。
        last_interacted_at = COALESCE(EXCLUDED.last_interacted_at, agent_runtime_states.last_interacted_at),
        -- 不说就不变(NULL);说了就照写,'' = 宿主知道这条会话说不出具体模型,清掉,❌ 留着上一个模型冒充现在的。
        model_name = CASE WHEN p_model_name IS NULL THEN agent_runtime_states.model_name
                          ELSE NULLIF(btrim(p_model_name), '') END,
        active_chat_id = CASE WHEN EXCLUDED.activity_status = 'running' THEN EXCLUDED.active_chat_id ELSE NULL END,
        -- 读数每次都覆盖:说不出读数的写(NULL)就是「这一行此刻没有读数」,❌ 留着上一句。
        agent_status = EXCLUDED.agent_status,
        agent_status_detail = EXCLUDED.agent_status_detail
    RETURNING *
    INTO v_row;

    RETURN v_row;
END;
$$;

-- Replacing functions closes their API grants. Only the original authenticated callers may read or report.
REVOKE ALL ON FUNCTION identity.set_agent_runtime_state FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION identity.set_agent_runtime_state TO authenticated;
GRANT EXECUTE ON FUNCTION identity.get_agent_presence_batch(text[]) TO authenticated;
ALTER TABLE identity.agent_runtime_states DROP COLUMN agent_start_phase;
DELETE FROM gugu_install.releases WHERE version = '20261226188500_agent_start_phase';
NOTIFY pgrst, 'reload schema';
COMMIT;
