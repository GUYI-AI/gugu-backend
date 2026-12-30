-- Only permanent agent removal gives up the seats. A stale mention must still
-- distinguish this agent from an unrelated removed identity. See docs/removed-agent-mentions.md.
-- Retire the pre-existing rows separately with ops/retire-removed-agent-seats.sql.
SET LOCAL lock_timeout = '5s';
SET LOCAL search_path = pg_catalog;

-- A rollback that found historical mentions keeps their two keys for the next install.
CREATE TABLE IF NOT EXISTS chat_private.removed_agent_rooms (
    user_id text NOT NULL REFERENCES identity.users(id) ON DELETE CASCADE,
    chat_id text NOT NULL REFERENCES chat.chats(id) ON DELETE CASCADE,
    PRIMARY KEY (user_id, chat_id)
);
CREATE INDEX IF NOT EXISTS removed_agent_rooms_chat ON chat_private.removed_agent_rooms(chat_id);
REVOKE ALL ON chat_private.removed_agent_rooms FROM PUBLIC, anon, authenticated, service_role;
ALTER TABLE chat_private.removed_agent_rooms ENABLE ROW LEVEL SECURITY;

CREATE OR REPLACE FUNCTION chat_private.is_removed_agent_seat(p_chat_id text, p_user_id text)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $fn$
    SELECT EXISTS (SELECT 1 FROM identity.users u
                    WHERE u.id = p_user_id AND u.type = 'agent' AND u.removed_at IS NOT NULL)
       AND EXISTS (
           SELECT 1 FROM (SELECT p_chat_id AS id UNION ALL
                          SELECT t.source_chat_id FROM chat.chats t WHERE t.id=p_chat_id AND t.kind='topic') room
           WHERE EXISTS (SELECT 1 FROM chat.chat_members m WHERE m.user_id=p_user_id AND m.chat_id=room.id)
              OR EXISTS (SELECT 1 FROM chat_private.removed_agent_rooms h WHERE h.user_id=p_user_id AND h.chat_id=room.id))
$fn$;
REVOKE ALL ON FUNCTION chat_private.is_removed_agent_seat(text,text) FROM PUBLIC, anon, authenticated, service_role;

-- An agent that never spoke may still be named in a message. Only the subject's
-- rooms change here. The reader must still be an active member of the room or source.
DO $names$
DECLARE def text := pg_get_functiondef('identity.agent_visible(text)'::regprocedure);
    marker constant text := 'SELECT seat.chat_id FROM chat.chat_members seat WHERE seat.user_id = p_agent_user_id';
    extra constant text := $rooms$
                    UNION ALL
                    SELECT h.chat_id FROM chat_private.removed_agent_rooms h WHERE h.user_id = p_agent_user_id$rooms$;
BEGIN
    IF length(def)-length(replace(def,marker,'')) <> length(marker) THEN
        RAISE EXCEPTION 'Unexpected agent_visible definition';
    END IF;
    IF strpos(def,marker || extra)=0 THEN
        EXECUTE replace(def,marker,marker || extra);
    END IF;
END $names$;
GRANT EXECUTE ON FUNCTION identity.agent_visible(text) TO authenticated;

-- The owner's later departure used to remove the agent's silent seat as well.
-- Keep its old visibility boundary. Topic departures follow the same trigger.
DO $leave$
DECLARE def text := pg_get_functiondef('chat.leave_topics_of_source_line()'::regprocedure);
    marker constant text := '        DELETE FROM chat.chat_members m USING identity.users a';
    extra constant text := $pairs$        DELETE FROM chat_private.removed_agent_rooms h USING identity.users a
         WHERE h.chat_id = OLD.chat_id AND h.user_id = a.id AND a.owner_user_id = OLD.user_id;
$pairs$;
BEGIN
    IF length(def)-length(replace(def,marker,'')) <> length(marker) THEN
        RAISE EXCEPTION 'Unexpected leave_topics_of_source_line definition';
    END IF;
    IF strpos(def,extra || marker)=0 THEN
        EXECUTE replace(def,marker,extra || marker);
    END IF;
END $leave$;

-- Check the locked liveness row, including a join that waited on a simultaneous removal.
-- Only edit the locking statement. Keep the prior contact-block check and its join-request exception.
DO $join$
DECLARE def text := pg_get_functiondef('chat.lock_joiner_liveness()'::regprocedure);
    old_sql constant text := $old$PERFORM 1 FROM identity.member_liveness l WHERE l.user_id = NEW.user_id FOR SHARE;$old$;
    new_sql constant text := $new$IF (SELECT l.is_live FROM identity.member_liveness l WHERE l.user_id = NEW.user_id FOR SHARE) IS FALSE THEN
        IF EXISTS (SELECT 1 FROM identity.users u WHERE u.id=NEW.user_id AND u.type='agent')
           AND EXISTS (SELECT 1 FROM chat.chats c WHERE c.id=NEW.chat_id AND c.kind IN ('group','topic')) THEN
            RAISE EXCEPTION 'identity_removed: cannot join a room' USING ERRCODE='55000';
        END IF;
    END IF;$new$;
BEGIN
    IF length(def)-length(replace(def,old_sql,'')) <> length(old_sql)
       OR strpos(def,'chat_private.sender_blocked(NEW.user_id,')=0 THEN
        RAISE EXCEPTION 'Unexpected lock_joiner_liveness definition';
    END IF;
    EXECUTE replace(def,old_sql,new_sql);
END $join$;

-- Identity removal already publishes to its original audience. Physical deletion
-- of an invisible seat must not fan out another roster revision to every member.
DO $edit$
DECLARE
    target constant regprocedure := 'chat.publish_membership_revision()'::regprocedure;
    def text := pg_get_functiondef(target);
    marker constant text := E'BEGIN\n    IF TG_OP = ''UPDATE''';
    guard constant text := $guard$BEGIN
    IF TG_OP = 'DELETE' AND EXISTS (SELECT 1 FROM chat_private.removed_agent_rooms h
            WHERE h.user_id=OLD.user_id AND h.chat_id=OLD.chat_id) THEN
        RETURN OLD;
    END IF;
    IF TG_OP = 'UPDATE'$guard$;
BEGIN
    IF length(def)-length(replace(def,marker,'')) <> length(marker) THEN
        RAISE EXCEPTION 'Unexpected publish_membership_revision definition';
    END IF;
    EXECUTE replace(def,marker,guard);
END $edit$;

-- Save topic links too, before leave_topics_of_source_line can cascade to them.
-- Only a still-present seat of a permanently removed agent may become a historical pair.
CREATE FUNCTION chat_private.retire_removed_agent_seats(p_agents text[]) RETURNS integer
LANGUAGE plpgsql SET search_path = '' AS $fn$
DECLARE n integer;
BEGIN
    INSERT INTO chat_private.removed_agent_rooms(user_id,chat_id)
        SELECT m.user_id,m.chat_id FROM chat.chat_members m
        JOIN identity.users u ON u.id=m.user_id AND u.type='agent' AND u.removed_at IS NOT NULL
        JOIN chat.chats c ON c.id=m.chat_id AND c.kind IN ('group','topic')
        WHERE m.user_id=ANY(p_agents)
        ORDER BY m.user_id,m.chat_id FOR UPDATE OF m
        ON CONFLICT DO NOTHING;
    WITH gone AS (
        DELETE FROM chat.chat_members m USING chat_private.removed_agent_rooms h
        WHERE h.user_id=ANY(p_agents) AND m.user_id=h.user_id AND m.chat_id=h.chat_id RETURNING 1
    ) SELECT count(*) INTO n FROM gone;
    RETURN n;
END $fn$;
REVOKE ALL ON FUNCTION chat_private.retire_removed_agent_seats(text[]) FROM PUBLIC, anon, authenticated, service_role;

CREATE FUNCTION chat_private.retire_agent_on_removal() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $fn$
BEGIN
    PERFORM chat_private.retire_removed_agent_seats(ARRAY[NEW.id]);
    RETURN NEW;
END $fn$;
REVOKE ALL ON FUNCTION chat_private.retire_agent_on_removal() FROM PUBLIC, anon, authenticated, service_role;

-- @@@audience-before-leave - users_note_identity_removal and users_publish_identity_removal
-- need the old rooms. Run after both, in the same transaction, under archive_user's line locks.
CREATE TRIGGER users_zz_retire_agent_seats AFTER UPDATE OF removed_at ON identity.users
FOR EACH ROW WHEN (OLD.removed_at IS NULL AND NEW.removed_at IS NOT NULL AND NEW.type='agent')
EXECUTE FUNCTION chat_private.retire_agent_on_removal();
