-- Rollback of 20261226180700_removed_agent_waits.sql: identity.archive_user and chat.publish_member_change leave the waits
-- of a removed agent, and one can be recorded for it again. The rows the release deleted are not brought back.
BEGIN;
SET LOCAL lock_timeout = '5s';
SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('gugu:foundation-install:v1', 0));
DO $order$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM gugu_install.releases WHERE version = '20261226180700_removed_agent_waits')
       OR EXISTS (SELECT 1 FROM gugu_install.releases WHERE version <> 'foundation-v1' AND version > '20261226180700_removed_agent_waits') THEN
        RAISE EXCEPTION '20261226180700_removed_agent_waits rollback requires its release and no later release';
    END IF;
END $order$;

DO $edit$
DECLARE def text := pg_get_functiondef('identity.archive_user(text,boolean)'::regprocedure);
    added constant text := $body$
    DELETE FROM chat.message_agent_waits a WHERE a.agent_user_id = target.id;$body$;
BEGIN
    IF length(def) - length(replace(def, added, '')) <> length(added) THEN
        RAISE EXCEPTION 'Unexpected archive_user definition';
    END IF;
    EXECUTE replace(def, added, '');
END $edit$;
GRANT EXECUTE ON FUNCTION identity.archive_user(text, boolean) TO authenticated;

DO $edit$
DECLARE def text := pg_get_functiondef('chat.publish_member_change()'::regprocedure);
    added constant text := $body$    DELETE FROM chat.message_agent_waits a USING chat.messages x
             WHERE a.agent_user_id = m.user_id AND x.id = a.message_id AND x.chat_id = m.chat_id;
    $body$;
BEGIN
    IF length(def) - length(replace(def, added, '')) <> length(added) THEN
        RAISE EXCEPTION 'Unexpected publish_member_change definition';
    END IF;
    EXECUTE replace(def, added, '');
END $edit$;

CREATE OR REPLACE FUNCTION chat_private.record_agent_wait(p_message_id text, p_agent_user_id text, p_owner_user_id text)
RETURNS void LANGUAGE sql SET search_path = '' AS $function$
    INSERT INTO chat.message_agent_waits (message_id, agent_user_id)
    SELECT m.id, w.agent_user_id
      FROM chat.messages m
      JOIN chat.message_agent_wakes w ON w.message_id = m.id AND w.agent_user_id = p_agent_user_id
      JOIN identity.users u ON u.id = w.agent_user_id AND u.owner_user_id = p_owner_user_id
     WHERE m.id = p_message_id AND m.deleted_at IS NULL AND m.retracted_at IS NULL AND NOT m.is_whisper
       AND NOT EXISTS (SELECT 1 FROM chat.message_deliveries d
                        WHERE d.message_id = m.id AND d.device_id = 'gugu-agent:' || w.agent_user_id AND d.status = 'read')
       AND NOT EXISTS (SELECT 1 FROM chat.chat_members cm
                        WHERE cm.chat_id = m.chat_id AND cm.user_id = w.agent_user_id AND cm.last_read_seq >= m.seq)
       AND NOT EXISTS (SELECT 1 FROM chat.message_agent_delivery_blocks b
                        WHERE b.message_id = m.id AND b.agent_user_id = w.agent_user_id)
    ON CONFLICT DO NOTHING
$function$;

DELETE FROM gugu_install.releases WHERE version = '20261226180700_removed_agent_waits';
COMMIT;
