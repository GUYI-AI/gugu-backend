-- Stage only the agent key. The flush builds the current value after
-- assigning its presence revision. Keep the viewer set and delivery order.
-- Rollback in ops/rollback-stage-presence-by-id.sql.
SET LOCAL lock_timeout = '5s';
SET LOCAL search_path = pg_catalog;

CREATE FUNCTION identity.fan_agent_presence_to_viewers(p_agent_user_id text) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'identity', 'chat', 'realtime', 'public', 'pg_catalog'
    AS $$
DECLARE
    viewer_user_id TEXT;
    v_resource_key JSONB;
BEGIN
    -- Both live and removed agents have a payload. An erased agent may
    -- have only a tombstone. A device edge can outlive both records.
    IF NOT EXISTS (SELECT 1 FROM identity.users WHERE id = p_agent_user_id AND type = 'agent')
       AND NOT EXISTS (SELECT 1 FROM identity.agent_lifecycle_tombstones WHERE agent_user_id = p_agent_user_id) THEN
        RETURN;
    END IF;

    -- The value is built once at commit for all viewers (chat.flush_pending_user_revisions, 20261214151000).
    v_resource_key := jsonb_build_object('agent_user_id', p_agent_user_id);

    FOR viewer_user_id IN
        SELECT DISTINCT candidate.user_id
          FROM (
            SELECT unnest(t.presence_viewer_user_ids) AS user_id
              FROM identity.agent_lifecycle_tombstones t
             WHERE t.agent_user_id = p_agent_user_id
            UNION
            SELECT u.owner_user_id
              FROM identity.users u
             WHERE u.id = p_agent_user_id
               AND u.type = 'agent'
               AND u.owner_user_id IS NOT NULL
            UNION
            SELECT CASE WHEN f.user_a_id = p_agent_user_id THEN f.user_b_id ELSE f.user_a_id END
              FROM identity.active_friendships f
             WHERE f.user_a_id = p_agent_user_id OR f.user_b_id = p_agent_user_id
            UNION
            SELECT cm_self.user_id
              FROM chat.active_members cm_agent
              JOIN chat.active_members cm_self ON cm_self.chat_id = cm_agent.chat_id
             WHERE cm_agent.user_id = p_agent_user_id
               AND cm_self.user_id <> p_agent_user_id
          ) candidate
          JOIN identity.users viewer ON viewer.id = candidate.user_id
                                    AND viewer.type = 'human'
         WHERE candidate.user_id IS NOT NULL
         ORDER BY candidate.user_id
    LOOP
        PERFORM chat.stage_user_revision(viewer_user_id, 'presence_changed', v_resource_key, false, 'presence');
    END LOOP;
END;
$$;
REVOKE ALL ON FUNCTION identity.fan_agent_presence_to_viewers(text) FROM PUBLIC, anon, authenticated, service_role;
COMMENT ON FUNCTION identity.fan_agent_presence_to_viewers(text) IS
'Stages one presence_changed row per human viewer of the agent. At commit chat.flush_pending_user_revisions turns them into one agent_presence_changed user event per viewer naming the agents; nothing is written to chat.account_revisions (20261206141500).';

-- Edit each installed caller once. The job keeps the install lock and
-- reacquires it on each transaction boundary, including mid-batch.
DO $edit$
DECLARE
    fn regprocedure;
    def text;
    part record;
BEGIN
    FOREACH fn IN ARRAY ARRAY[
        'identity.broadcast_agent_presence_from_runtime()'::regprocedure,
        'identity.drain_device_presence(integer,integer)'::regprocedure,
        'identity.set_agent_desired_status(text,text)'::regprocedure,
        'identity.set_agent_session_archival(text,text,uuid,bigint,timestamp with time zone,jsonb)'::regprocedure
    ] LOOP
        def := pg_get_functiondef(fn);
        FOR part IN SELECT * FROM (VALUES
            ('identity.broadcast_agent_presence_from_runtime()'::regprocedure,
$before$DECLARE
    v_payload JSONB;
BEGIN
    -- Recent actions$before$,
$after$BEGIN
    -- Recent actions$after$),
            ('identity.broadcast_agent_presence_from_runtime()'::regprocedure,
$before$    v_payload := identity.build_agent_presence_payload(NEW.agent_user_id);
    IF v_payload IS NULL THEN
        RETURN NEW;
    END IF;

    PERFORM identity.fan_agent_presence_to_viewers(NEW.agent_user_id, v_payload);$before$,
$after$    PERFORM identity.fan_agent_presence_to_viewers(NEW.agent_user_id);$after$),
            ('identity.drain_device_presence(integer,integer)'::regprocedure,
$before$    v_agent text;
    v_payload jsonb;
    i integer;$before$,
$after$    v_agent text;
    i integer;$after$),
            ('identity.drain_device_presence(integer,integer)'::regprocedure,
$before$            v_payload := identity.build_agent_presence_payload(v_agent);
            IF v_payload IS NOT NULL THEN
                PERFORM identity.fan_agent_presence_to_viewers(v_agent, v_payload);
            END IF;$before$,
$after$            PERFORM identity.fan_agent_presence_to_viewers(v_agent);$after$),
            ('identity.set_agent_desired_status(text,text)'::regprocedure,
$before$PERFORM identity.fan_agent_presence_to_viewers(v_agent.id, identity.build_agent_presence_payload(v_agent.id));$before$,
$after$PERFORM identity.fan_agent_presence_to_viewers(v_agent.id);$after$),
            ('identity.set_agent_session_archival(text,text,uuid,bigint,timestamp with time zone,jsonb)'::regprocedure,
$before$PERFORM identity.fan_agent_presence_to_viewers(agent.id, identity.build_agent_presence_payload(agent.id));$before$,
$after$PERFORM identity.fan_agent_presence_to_viewers(agent.id);$after$)
        ) edits(target, old_sql, new_sql) WHERE target = fn LOOP
            IF length(def) - length(replace(def, part.old_sql, '')) <> length(part.old_sql) THEN
                RAISE EXCEPTION 'Unexpected definition of %', fn;
            END IF;
            def := replace(def, part.old_sql, part.new_sql);
        END LOOP;
        EXECUTE def;
    END LOOP;
END $edit$;

-- The API guard revokes authenticated access on replacement.
GRANT EXECUTE ON FUNCTION identity.set_agent_desired_status(text,text) TO authenticated;
GRANT EXECUTE ON FUNCTION identity.set_agent_session_archival(text,text,uuid,bigint,timestamp with time zone,jsonb) TO authenticated;
DROP FUNCTION identity.fan_agent_presence_to_viewers(text,jsonb);
