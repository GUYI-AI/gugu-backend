-- Planning the delegated and source seats on every call costs work even for a
-- personal seat. Keep those checks in a separate statement, planned on demand.
-- Rollback in ops/rollback-defer-delegated-probe-plans.sql.
SET LOCAL lock_timeout = '5s';

CREATE OR REPLACE FUNCTION chat.caller_may_probe_chat(p_chat_id text)
RETURNS boolean
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path TO ''
AS $$
BEGIN
    IF (SELECT auth.uid()) IS NULL
        OR EXISTS (
            SELECT 1 FROM chat.active_members cm
             WHERE cm.chat_id = p_chat_id AND cm.user_id = (SELECT auth.uid())::text
               AND chat.is_acting_as(cm.user_id)
        ) THEN
        RETURN true;
    END IF;

    RETURN EXISTS (
            WITH owned AS MATERIALIZED (
                SELECT cm.user_id FROM chat.active_members cm
                  JOIN identity.users u ON u.id = cm.user_id AND u.owner_user_id = (SELECT auth.uid())::text
                 WHERE cm.chat_id = p_chat_id
            )
            SELECT 1 FROM owned WHERE chat.is_acting_as(user_id)
        )
        OR EXISTS (
            SELECT 1 FROM chat.chats t
             WHERE t.id = p_chat_id AND t.kind = 'topic' AND t.source_chat_id IS NOT NULL
               AND (EXISTS (
                    SELECT 1 FROM chat.active_members cm
                     WHERE cm.chat_id = t.source_chat_id AND cm.user_id = (SELECT auth.uid())::text
                       AND chat.is_acting_as(cm.user_id)
               ) OR EXISTS (
                    WITH owned AS MATERIALIZED (
                        SELECT cm.user_id FROM chat.active_members cm
                          JOIN identity.users u ON u.id = cm.user_id AND u.owner_user_id = (SELECT auth.uid())::text
                         WHERE cm.chat_id = t.source_chat_id
                    )
                    SELECT 1 FROM owned WHERE chat.is_acting_as(user_id)
               ))
        );
END;
$$;

-- Reapply the existing grants after the API-close trigger.
REVOKE ALL ON FUNCTION chat.caller_may_probe_chat(text) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION chat.caller_may_probe_chat(text) TO authenticated, service_role;
