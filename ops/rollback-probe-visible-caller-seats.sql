-- Restore the original caller ID arrays while this is the latest migration.
BEGIN;
SET LOCAL lock_timeout = '5s';
SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('gugu:foundation-install:v1', 0));
DO $order$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM gugu_install.releases WHERE version = '20261226188200_probe_visible_caller_seats')
       OR EXISTS (SELECT 1 FROM gugu_install.releases WHERE version <> 'foundation-v1' AND version > '20261226188200_probe_visible_caller_seats') THEN
        RAISE EXCEPTION '20261226188200_probe_visible_caller_seats rollback requires its release and no later release';
    END IF;
END $order$;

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

-- Reapply the existing grants after the API-close trigger.
REVOKE ALL ON FUNCTION chat.caller_may_probe_chat(text) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION chat.caller_may_probe_chat(text) TO authenticated, service_role;

DELETE FROM gugu_install.releases WHERE version = '20261226188200_probe_visible_caller_seats';
COMMIT;
