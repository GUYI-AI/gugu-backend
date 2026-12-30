-- active_members already excludes removed and archived identities via
-- member_liveness. Discard them before constructing the caller's ID array,
-- so a retained historical seat never reaches the acting-as check.
-- Keep the active seat, topic source and acting-as checks in both branches.
-- Rollback in ops/rollback-probe-visible-caller-seats.sql.
SET LOCAL lock_timeout = '5s';

CREATE OR REPLACE FUNCTION chat.caller_may_probe_chat(p_chat_id text)
RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path TO ''
AS $$
    SELECT (SELECT auth.uid()) IS NULL
        OR EXISTS (
            SELECT 1
              FROM chat.active_members cm
             WHERE cm.chat_id = p_chat_id
               AND cm.user_id = ANY (ARRAY(SELECT u.id FROM identity.users u
                   WHERE (u.id = (SELECT auth.uid())::text OR u.owner_user_id = (SELECT auth.uid())::text)
                     AND u.removed_at IS NULL AND u.session_archived_at IS NULL))
               AND chat.is_acting_as(cm.user_id)
        )
        OR EXISTS (
            SELECT 1
              FROM chat.chats t
              JOIN chat.active_members cm2 ON cm2.chat_id = t.source_chat_id
             WHERE t.id = p_chat_id
               AND t.kind = 'topic'
               AND t.source_chat_id IS NOT NULL
               AND cm2.user_id = ANY (ARRAY(SELECT u.id FROM identity.users u
                   WHERE (u.id = (SELECT auth.uid())::text OR u.owner_user_id = (SELECT auth.uid())::text)
                     AND u.removed_at IS NULL AND u.session_archived_at IS NULL))
               AND chat.is_acting_as(cm2.user_id)
        );
$$;

-- Reapply the existing grants after the API-close trigger.
REVOKE ALL ON FUNCTION chat.caller_may_probe_chat(text) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION chat.caller_may_probe_chat(text) TO authenticated, service_role;
