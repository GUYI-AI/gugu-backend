-- Preserve the work reading and its detail even during a start. A writer omitting the
-- optional phase clears it. An older reader can ignore the extra presence property.
-- Rollback in ops/rollback-agent-start-phase.sql.
SET LOCAL lock_timeout = '5s';
SET LOCAL search_path = pg_catalog;
ALTER TABLE identity.agent_runtime_states ADD COLUMN agent_start_phase text
    CHECK (agent_start_phase IN ('starting', 'resuming', 'failed'));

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
        'identity.agent_presence_reach(jsonb)'::regprocedure,
        'identity.set_agent_runtime_state'::regproc::regprocedure
    ]) LOOP
        def := pg_get_functiondef(fn);
        FOR part IN SELECT * FROM (VALUES
            ('identity.broadcast_agent_presence_from_runtime'::regproc,
             'AND NEW.agent_status_detail IS NOT DISTINCT FROM OLD.agent_status_detail',
             'AND NEW.agent_status_detail IS NOT DISTINCT FROM OLD.agent_status_detail
       AND NEW.agent_start_phase IS NOT DISTINCT FROM OLD.agent_start_phase'),
            ('identity.build_agent_presence_payload'::regproc,
             '''agent_status_detail'',  r.agent_status_detail,',
             '''agent_status_detail'',  r.agent_status_detail,
            ''agent_start_phase'',    r.agent_start_phase,'),
            ('identity.get_agent_presence_batch'::regproc,
             '''agent_status_detail'',  r.agent_status_detail,',
             '''agent_status_detail'',  r.agent_status_detail,
            ''agent_start_phase'',    r.agent_start_phase,'),
            ('identity.agent_presence_reach'::regproc,
             '"agent_status_detail": null}',
             '"agent_status_detail": null, "agent_start_phase": null}'),
            ('identity.set_agent_runtime_state'::regproc,
             'p_model_name text DEFAULT NULL::text)',
             'p_model_name text DEFAULT NULL::text, p_agent_start_phase text DEFAULT NULL::text)'),
            ('identity.set_agent_runtime_state'::regproc,
             'agent_status, agent_status_detail, last_interacted_at,',
             'agent_status, agent_status_detail, agent_start_phase, last_interacted_at,'),
            ('identity.set_agent_runtime_state'::regproc,
             'p_agent_status, p_agent_status_detail, p_last_interacted_at,',
             'p_agent_status, p_agent_status_detail, p_agent_start_phase, p_last_interacted_at,'),
            ('identity.set_agent_runtime_state'::regproc,
             'agent_status_detail = EXCLUDED.agent_status_detail',
             'agent_status_detail = EXCLUDED.agent_status_detail,
        agent_start_phase = EXCLUDED.agent_start_phase')
        ) edits(target, old_sql, new_sql) WHERE target::oid = fn::oid LOOP
            IF length(def) - length(replace(def, part.old_sql, '')) <> length(part.old_sql) THEN
                RAISE EXCEPTION 'Unexpected definition of % at %', fn, part.old_sql;
            END IF;
            def := replace(def, part.old_sql, part.new_sql);
        END LOOP;
        -- The RPC must remain unambiguous for older callers with positional or named arguments.
        IF fn::oid = 'identity.set_agent_runtime_state'::regproc::oid THEN
            EXECUTE format('DROP FUNCTION %s', fn);
        END IF;
        EXECUTE def;
    END LOOP;
END $edit$;

-- Replacing functions closes their API grants. Only the original authenticated callers may read or report.
REVOKE ALL ON FUNCTION identity.set_agent_runtime_state FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION identity.set_agent_runtime_state TO authenticated;
GRANT EXECUTE ON FUNCTION identity.get_agent_presence_batch(text[]) TO authenticated;
NOTIFY pgrst, 'reload schema';
