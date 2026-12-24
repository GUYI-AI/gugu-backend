-- Restore the previous query plan without changing the file resolver contract.
BEGIN;
SET LOCAL lock_timeout = '5s';
SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('gugu:foundation-install:v1', 0));
DO $order$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM gugu_install.releases WHERE version = '20261221164500_resolve_each_attachment_once')
       OR EXISTS (SELECT 1 FROM gugu_install.releases WHERE version <> 'foundation-v1' AND version > '20261221164500_resolve_each_attachment_once') THEN
        RAISE EXCEPTION '20261221164500_resolve_each_attachment_once rollback requires its release and no later release';
    END IF;
END $order$;

CREATE OR REPLACE FUNCTION chat.file_resolve_as(p_ref jsonb, p_as text) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path='' AS $$
    -- The base answers first: it refuses a malformed reference and an actor the caller may not act as.
    SELECT CASE WHEN answer.r->>'status' = 'gone' AND p_ref ? 'message_id'
            AND EXISTS (SELECT 1 FROM chat.messages m WHERE m.id = p_ref->>'message_id' AND m.retracted_at IS NULL AND m.deleted_at IS NULL
                AND chat.is_chat_member(m.chat_id, chat.workspace_actor_for(p_as)))
            AND NOT chat.can_read_message(p_ref->>'message_id', chat.workspace_actor_for(p_as))
        THEN jsonb_build_object('status', 'denied') ELSE answer.r END
    FROM (SELECT chat.file_resolve_access_base(p_ref, p_as) AS r) answer
$$;
ALTER FUNCTION chat.file_resolve_as(jsonb,text) OWNER TO postgres;
REVOKE ALL ON FUNCTION chat.file_resolve_as(jsonb,text) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION chat.file_resolve_as(jsonb,text) TO authenticated;

DELETE FROM gugu_install.releases WHERE version = '20261221164500_resolve_each_attachment_once';
NOTIFY pgrst, 'reload schema';
COMMIT;
