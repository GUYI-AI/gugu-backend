-- Takes 20261226190200_invitation_ends_with_inviter_seat back. The invitations it refused stay refused: none could be
-- accepted.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL search_path = pg_catalog;
SELECT pg_advisory_xact_lock(hashtextextended('gugu:foundation-install:v1', 0));
DO $order$
BEGIN
    IF (SELECT max(version) FROM gugu_install.releases WHERE version <> 'foundation-v1')
        IS DISTINCT FROM '20261226190200_invitation_ends_with_inviter_seat' THEN
        RAISE EXCEPTION 'Rollback requires 20261226190200_invitation_ends_with_inviter_seat as the latest release';
    END IF;
END $order$;

DO $edit$
DECLARE def text := pg_get_functiondef('chat.publish_member_change()'::regprocedure);
    added constant text := $body$
        UPDATE chat.group_invitations SET status = 'rejected', updated_at = now()
         WHERE chat_id = m.chat_id AND inviter_user_id = m.user_id AND status = 'pending';$body$;
BEGIN
    IF length(def) - length(replace(def, added, '')) <> length(added) THEN
        RAISE EXCEPTION 'Unexpected publish_member_change definition';
    END IF;
    EXECUTE replace(def, added, '');
END $edit$;

DELETE FROM gugu_install.releases WHERE version = '20261226190200_invitation_ends_with_inviter_seat';
COMMIT;
