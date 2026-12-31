-- Restore the exact definition and grants from 20261226188200.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL search_path = pg_catalog;
SELECT pg_advisory_xact_lock(hashtextextended('gugu:foundation-install:v1', 0));
DO $order$
BEGIN
    IF (SELECT max(version) FROM gugu_install.releases WHERE version <> 'foundation-v1')
        IS DISTINCT FROM '20261226189600_defer_delegated_probe_plans' THEN
        RAISE EXCEPTION 'Rollback requires 20261226189600_defer_delegated_probe_plans as the latest release';
    END IF;
END $order$;

CREATE OR REPLACE FUNCTION chat.caller_may_probe_chat(p_chat_id text)
RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path TO ''
AS $$
    SELECT (SELECT auth.uid()) IS NULL
        OR EXISTS (
            SELECT 1 FROM chat.active_members cm
             WHERE cm.chat_id = p_chat_id AND cm.user_id = (SELECT auth.uid())::text
               AND chat.is_acting_as(cm.user_id)
        )
        OR EXISTS (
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
$$;

-- Reapply the existing grants after the API-close trigger.
REVOKE ALL ON FUNCTION chat.caller_may_probe_chat(text) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION chat.caller_may_probe_chat(text) TO authenticated, service_role;

DELETE FROM gugu_install.releases WHERE version = '20261226189600_defer_delegated_probe_plans';
COMMIT;
