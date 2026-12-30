-- Restore the prior enqueue query while this is the latest release.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL search_path = pg_catalog;
SELECT pg_advisory_xact_lock(hashtextextended('gugu:foundation-install:v1', 0));
DO $order$
BEGIN
    IF (SELECT max(version) FROM gugu_install.releases WHERE version <> 'foundation-v1')
        IS DISTINCT FROM '20261226187800_enqueue_admitted_agents' THEN
        RAISE EXCEPTION 'Rollback requires 20261226187800_enqueue_admitted_agents as the latest release';
    END IF;
END $order$;

DO $edit$
DECLARE
    target constant regprocedure := 'chat.enqueue_agent_deliver_device_command()'::regprocedure;
    before_insert constant text := $old$     -- The admission trigger runs first. Select its visible recipients before
     -- rechecking the current delivery policy, including sender blocks.
     WITH admitted AS MATERIALIZED (
         SELECT m.user_id, m.listen_mode, m.notification_level
           FROM chat.message_agent_wakes w
           JOIN chat.active_members m ON m.chat_id = NEW.chat_id AND m.user_id = w.agent_user_id
          WHERE w.message_id = NEW.id
     )
     INSERT INTO identity.gugu_device_commands (user_id, device_id, type, payload)$old$;
    after_insert constant text := $new$     INSERT INTO identity.gugu_device_commands (user_id, device_id, type, payload)$new$;
    before_join constant text := $old$     FROM chat.chats c
     CROSS JOIN admitted cm
     JOIN identity.users u
       ON u.id = cm.user_id
      AND u.type = 'agent'
      AND u.owner_user_id IS NOT NULL
      AND u.device_id IS NOT NULL
      AND u.desired_status = 'online'
      AND u.session_archived_at IS NULL$old$;
    after_join constant text := $new$     FROM chat.chats c
     JOIN chat.active_members cm ON cm.chat_id = c.id
     JOIN identity.users u
       ON u.id = cm.user_id
      AND u.type = 'agent'
      AND u.owner_user_id IS NOT NULL
      AND u.device_id IS NOT NULL
      AND u.desired_status = 'online'
      AND u.session_archived_at IS NULL
      AND EXISTS (SELECT 1 FROM chat.message_agent_wakes w WHERE w.message_id = NEW.id AND w.agent_user_id = u.id)$new$;
    def text := pg_get_functiondef(target);
    grants aclitem[] := (SELECT proacl FROM pg_proc WHERE oid = target);
BEGIN
    IF length(def) - length(replace(def, before_insert, '')) <> length(before_insert)
       OR length(def) - length(replace(def, before_join, '')) <> length(before_join) THEN
        RAISE EXCEPTION 'Unexpected definition of %', target;
    END IF;
    EXECUTE replace(replace(def, before_insert, after_insert), before_join, after_join);
    IF (SELECT proacl FROM pg_proc WHERE oid = target) IS DISTINCT FROM grants THEN
        RAISE EXCEPTION 'Unexpected permission change on %', target;
    END IF;
END $edit$;

DELETE FROM gugu_install.releases WHERE version = '20261226187800_enqueue_admitted_agents';
COMMIT;
