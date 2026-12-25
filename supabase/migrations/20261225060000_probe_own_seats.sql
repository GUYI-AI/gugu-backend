-- chat.caller_may_probe_chat answers "is the caller, or an agent they own, in this conversation". It asked
-- chat.is_acting_as about every member until one said yes, so the cost grew with the position of the caller in the
-- member list, twice per address of a message: in a 500-member group a late joiner's message to 10 people took 6 s,
-- and to 20 people ran into the 8 s statement timeout.
--
-- is_acting_as can only be true for the caller's own account or an agent they own, so only those seats are asked now.
-- Which seats pass is unchanged. Rollback: ops/rollback-probe-own-seats.sql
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
                   WHERE u.id = (SELECT auth.uid())::text OR u.owner_user_id = (SELECT auth.uid())::text))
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
                   WHERE u.id = (SELECT auth.uid())::text OR u.owner_user_id = (SELECT auth.uid())::text))
               AND chat.is_acting_as(cm2.user_id)
        );
$$;

-- Replacing a function runs the API-close guard, so its grants are stated again.
REVOKE ALL ON FUNCTION chat.caller_may_probe_chat(text) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION chat.caller_may_probe_chat(text) TO authenticated, service_role;
