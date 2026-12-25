-- Who may read an agent's row in identity.users: its owner, the people who share a conversation with it, and the people
-- a request links it to. Rows of people are unchanged.
--
-- The policy only names identity.agent_visible, so a later change to the rule replaces the function and leaves the
-- policy alone. On Supabase a policy statement locks 23 tables of Auth, Storage and Realtime as well as its own table,
-- and requests lock some of them in another order. So a try gives up quickly and lets them pass: it waits 40 ms at most
-- for each table, 0.96 s for all 24. At most 10 tries, 0.2 to 0.5 s apart. After the last one the release fails with
-- 55P03 and changes nothing: run the installer again.
-- Rollback: ops/rollback-agent-rows-follow-conversations.sql
SET LOCAL lock_timeout = '40ms';

CREATE FUNCTION identity.agent_visible(p_agent_user_id text)
RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path TO ''
AS $$
    SELECT
        -- It has a seat, or has spoken, in a conversation the caller can read. An archived or removed agent keeps its seat;
        -- one that left has none, and keeps its name where it spoke.
        EXISTS (
            SELECT 1
              FROM (SELECT seat.chat_id FROM chat.chat_members seat WHERE seat.user_id = p_agent_user_id
                    UNION ALL
                    SELECT DISTINCT m.chat_id FROM chat.messages m WHERE m.sender_user_id = p_agent_user_id) place
              JOIN chat.chats c ON c.id = place.chat_id
             -- A topic is read through its source group. LIMIT keeps this one indexed lookup per conversation.
             WHERE (SELECT true FROM chat.active_members mine
                     WHERE mine.chat_id = ANY (ARRAY[c.id, c.source_chat_id])
                       AND mine.user_id = (SELECT auth.uid()::text) LIMIT 1))
        -- A request links it to the caller: to join (or bring an agent into) a group they manage,
        -- inviting them, or a contact request they sent.
        OR EXISTS (
            SELECT 1 FROM chat.group_join_requests r
             WHERE p_agent_user_id IN (r.requester_user_id, r.requested_by_user_id)
               AND (SELECT mine.role IN ('owner', 'admin') FROM chat.active_members mine
                     WHERE mine.chat_id = r.chat_id AND mine.user_id = (SELECT auth.uid()::text))
            UNION ALL
            SELECT 1 FROM chat.group_invitations i
             WHERE i.inviter_user_id = p_agent_user_id AND i.decision_user_id = (SELECT auth.uid()::text) AND i.status = 'pending'
            UNION ALL
            SELECT 1 FROM identity.friend_requests f
             WHERE f.receiver_id = p_agent_user_id AND f.sender_id = (SELECT auth.uid()::text))
$$;
REVOKE ALL ON FUNCTION identity.agent_visible(text) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION identity.agent_visible(text) TO authenticated;

DO $policy$
BEGIN
    FOR try IN 1..10 LOOP
        BEGIN
            ALTER POLICY users_select_all ON identity.users
                USING (type <> 'agent' OR owner_user_id = (SELECT auth.uid()::text) OR identity.agent_visible(id));
            RETURN;
        EXCEPTION WHEN lock_not_available THEN
            IF try = 10 THEN RAISE; END IF;
        END;
        PERFORM pg_catalog.pg_sleep(0.2 + pg_catalog.random() * 0.3);
    END LOOP;
END $policy$;
