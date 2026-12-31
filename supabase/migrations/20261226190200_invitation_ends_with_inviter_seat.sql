-- A group invitation is accepted on its inviter's membership (chat.require_group_inviter). Nothing ended the invitation
-- when that membership ended, so it stayed pending, could only fail with actor_not_member, and being the one pending
-- invitation of its group and invitee it was handed back to anyone who asked again. It now ends with the inviter's seat:
-- leaving, being removed and identity removal all delete that row.
--
-- Cost: one indexed update (group_invitations_pending) when a seat is deleted. Sending, listing, joining and accepting
-- are unchanged. One changed function, which locks no table; then the invitations already left behind are refused.
-- Rollback in ops/rollback-invitation-ends-with-inviter-seat.sql.
SET LOCAL lock_timeout = '5s';

-- A seat ends in several ways; each deletes the row, and chat.publish_member_change already runs for that.
DO $edit$
DECLARE def text := pg_get_functiondef('chat.publish_member_change()'::regprocedure);
    marker constant text := '    IF TG_OP = ''DELETE'' THEN';
    extra constant text := $body$
        UPDATE chat.group_invitations SET status = 'rejected', updated_at = now()
         WHERE chat_id = m.chat_id AND inviter_user_id = m.user_id AND status = 'pending';$body$;
BEGIN
    IF length(def) - length(replace(def, marker, '')) <> length(marker) THEN
        RAISE EXCEPTION 'Unexpected publish_member_change definition';
    END IF;
    IF strpos(def, marker || extra) = 0 THEN
        EXECUTE replace(def, marker, marker || extra);
    END IF;
END $edit$;

-- An agent removed before 20261226188600 can still hold its row, so a removed inviter counts as gone.
UPDATE chat.group_invitations i SET status = 'rejected', updated_at = now()
 WHERE i.status = 'pending'
   AND NOT EXISTS (SELECT 1 FROM chat.chat_members m JOIN identity.users u ON u.id = m.user_id
                    WHERE m.chat_id = i.chat_id AND m.user_id = i.inviter_user_id AND u.removed_at IS NULL);
