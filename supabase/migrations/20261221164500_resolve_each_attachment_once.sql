-- Resolve each reference once per reader, including every attachment projected by open_chat.
-- Keep the original checks, function identity and grants. Rollback in ops/rollback-resolve-each-attachment-once.sql.
SET LOCAL lock_timeout = '5s';

CREATE OR REPLACE FUNCTION chat.file_resolve_as(p_ref jsonb, p_as text) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path='' AS $$
    -- Without materialization the planner can evaluate the resolver for both the status and the returned value.
    WITH answer AS MATERIALIZED (SELECT chat.file_resolve_access_base(p_ref, p_as) AS r)
    SELECT CASE WHEN answer.r->>'status' = 'gone' AND p_ref ? 'message_id'
            AND EXISTS (SELECT 1 FROM chat.messages m WHERE m.id = p_ref->>'message_id' AND m.retracted_at IS NULL AND m.deleted_at IS NULL
                AND chat.is_chat_member(m.chat_id, chat.workspace_actor_for(p_as)))
            AND NOT chat.can_read_message(p_ref->>'message_id', chat.workspace_actor_for(p_as))
        THEN jsonb_build_object('status', 'denied') ELSE answer.r END
    FROM answer
$$;
ALTER FUNCTION chat.file_resolve_as(jsonb,text) OWNER TO postgres;
REVOKE ALL ON FUNCTION chat.file_resolve_as(jsonb,text) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION chat.file_resolve_as(jsonb,text) TO authenticated;
