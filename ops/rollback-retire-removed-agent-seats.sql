-- Stop physical retirement. Never recreate a removed social identity or a group membership.
-- Already retired pairs must keep supporting stale mentions through rollback and reinstallation.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL search_path = pg_catalog;
SELECT pg_advisory_xact_lock(hashtextextended('gugu:foundation-install:v1', 0));

DO $order$
DECLARE fn oid := 'chat_private.retire_agent_on_removal()'::regprocedure;
BEGIN
    IF (SELECT max(version) FROM gugu_install.releases WHERE version <> 'foundation-v1')
        IS DISTINCT FROM '20261226188600_retire_removed_agent_seats' THEN
        RAISE EXCEPTION 'Rollback requires 20261226188600_retire_removed_agent_seats as the latest release';
    END IF;
    IF EXISTS (SELECT FROM pg_depend d WHERE d.refclassid='pg_proc'::regclass AND d.refobjid=fn
        AND NOT (d.classid='pg_trigger'::regclass AND d.objid IN (
            SELECT oid FROM pg_trigger WHERE tgrelid='identity.users'::regclass AND tgname='users_zz_retire_agent_seats'
              AND tgfoid=fn))) THEN
        RAISE EXCEPTION 'Unexpected dependent on retire_agent_on_removal';
    END IF;
END $order$;
DROP FUNCTION chat_private.retire_agent_on_removal() CASCADE;
DROP FUNCTION chat_private.retire_removed_agent_seats(text[]);

DO $edit$
DECLARE
    def text := pg_get_functiondef('chat.publish_membership_revision()'::regprocedure);
    guard constant text := $guard$    IF TG_OP = 'DELETE' AND EXISTS (SELECT 1 FROM chat_private.removed_agent_rooms h
            WHERE h.user_id=OLD.user_id AND h.chat_id=OLD.chat_id) THEN
        RETURN OLD;
    END IF;
$guard$;
BEGIN
    IF length(def)-length(replace(def,guard,'')) <> length(guard) THEN
        RAISE EXCEPTION 'Unexpected publish_membership_revision definition';
    END IF;
    EXECUTE replace(def,guard,'');
END $edit$;

-- Only edit the locking statement. Keep the prior contact-block check and its join-request exception.
DO $join$
DECLARE def text := pg_get_functiondef('chat.lock_joiner_liveness()'::regprocedure);
    old_sql constant text := $old$IF (SELECT l.is_live FROM identity.member_liveness l WHERE l.user_id = NEW.user_id FOR SHARE) IS FALSE THEN
        IF EXISTS (SELECT 1 FROM identity.users u WHERE u.id=NEW.user_id AND u.type='agent')
           AND EXISTS (SELECT 1 FROM chat.chats c WHERE c.id=NEW.chat_id AND c.kind IN ('group','topic')) THEN
            RAISE EXCEPTION 'identity_removed: cannot join a room' USING ERRCODE='55000';
        END IF;
    END IF;$old$;
    new_sql constant text := $new$PERFORM 1 FROM identity.member_liveness l WHERE l.user_id = NEW.user_id FOR SHARE;$new$;
BEGIN
    IF length(def)-length(replace(def,old_sql,'')) <> length(old_sql)
       OR strpos(def,'chat_private.sender_blocked(NEW.user_id,')=0 THEN
        RAISE EXCEPTION 'Unexpected lock_joiner_liveness definition';
    END IF;
    EXECUTE replace(def,old_sql,new_sql);
END $join$;

DO $empty$
DECLARE leave_def text := pg_get_functiondef('chat.leave_topics_of_source_line()'::regprocedure);
    leave_extra constant text := $pairs$        DELETE FROM chat_private.removed_agent_rooms h USING identity.users a
         WHERE h.chat_id = OLD.chat_id AND h.user_id = a.id AND a.owner_user_id = OLD.user_id;
$pairs$;
    def text := pg_get_functiondef('identity.agent_visible(text)'::regprocedure);
    extra constant text := $rooms$
                    UNION ALL
                    SELECT h.chat_id FROM chat_private.removed_agent_rooms h WHERE h.user_id = p_agent_user_id$rooms$;
BEGIN
    IF NOT EXISTS (SELECT FROM chat_private.removed_agent_rooms) THEN
        CREATE OR REPLACE FUNCTION chat_private.is_removed_agent_seat(p_chat_id text, p_user_id text)
        RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $fn$
          SELECT EXISTS (
            SELECT 1 FROM identity.users u
             WHERE u.id = p_user_id AND u.type = 'agent' AND u.removed_at IS NOT NULL)
          AND EXISTS (
            SELECT 1 FROM chat.chat_members m
             WHERE m.user_id = p_user_id
               AND (m.chat_id = p_chat_id OR m.chat_id = (
                 SELECT t.source_chat_id FROM chat.chats t WHERE t.id = p_chat_id AND t.kind = 'topic')))
        $fn$;
        IF length(def)-length(replace(def,extra,'')) <> length(extra) THEN
            RAISE EXCEPTION 'Unexpected agent_visible definition';
        END IF;
        EXECUTE replace(def,extra,'');
        GRANT EXECUTE ON FUNCTION identity.agent_visible(text) TO authenticated;
        IF length(leave_def)-length(replace(leave_def,leave_extra,'')) <> length(leave_extra) THEN
            RAISE EXCEPTION 'Unexpected leave_topics_of_source_line definition';
        END IF;
        EXECUTE replace(leave_def,leave_extra,'');
        DROP TABLE chat_private.removed_agent_rooms;
    END IF;
END $empty$;
DELETE FROM gugu_install.releases WHERE version = '20261226188600_retire_removed_agent_seats';
COMMIT;
