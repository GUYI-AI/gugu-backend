-- A join can evaluate message_wakes_agent for every live identity, including
-- archived seats. Reuse the visible membership view for general eligibility
-- and keep the trigger's direct and reply exceptions. UNION counts a named
-- visible seat once. Removed identities belong to neither input.
-- Rollback in ops/rollback-select-wake-seats-first.sql.
SET LOCAL search_path = pg_catalog;

DO $edit$
DECLARE
    target constant regprocedure := 'chat.record_message_agent_wakes()'::regprocedure;
    original constant text := $prior$  SELECT COALESCE(jsonb_agg(jsonb_build_object('id', u.id, 'archived',
    u.session_archived_at IS NOT NULL OR EXISTS (
      SELECT 1 FROM identity.agent_session_archive_intervals i
      WHERE i.agent_user_id = u.id AND NEW.created_at >= i.archived_at
        AND (i.restored_at IS NULL OR NEW.created_at < i.restored_at)
    ))), '[]'::jsonb)
    INTO recipients FROM chat.chats c
    JOIN chat.live_identity_members cm ON cm.chat_id = c.id AND (chat_private.member_seat_visible(c.id, cm.user_id)
      OR cm.user_id = ANY(COALESCE(NEW.to_user_ids, ARRAY[]::text[])) OR cm.user_id = reply_target)$prior$;
    replacement constant text := $next$  -- Finish seat selection before the wake rule does per-reader work.
  -- A named or replied-to retained seat still needs an archival refusal.
  WITH candidates AS MATERIALIZED (
    SELECT user_id, listen_mode, notification_level
      FROM chat.active_members WHERE chat_id = NEW.chat_id
    UNION
    SELECT user_id, listen_mode, notification_level
      FROM chat.live_identity_members
     WHERE chat_id = NEW.chat_id
       AND (user_id = ANY(NEW.to_user_ids) OR user_id = reply_target)
  )
  SELECT COALESCE(jsonb_agg(jsonb_build_object('id', u.id, 'archived',
    u.session_archived_at IS NOT NULL OR EXISTS (
      SELECT 1 FROM identity.agent_session_archive_intervals i
      WHERE i.agent_user_id = u.id AND NEW.created_at >= i.archived_at
        AND (i.restored_at IS NULL OR NEW.created_at < i.restored_at)
    ))), '[]'::jsonb)
    INTO recipients FROM chat.chats c
    CROSS JOIN candidates cm$next$;
    def text := pg_get_functiondef(target);
    grants aclitem[] := (SELECT proacl FROM pg_proc WHERE oid = target);
BEGIN
    IF length(def) - length(replace(def, original, '')) <> length(original) THEN
        RAISE EXCEPTION 'Unexpected definition of %', target;
    END IF;
    EXECUTE replace(def, original, replacement);
    IF (SELECT proacl FROM pg_proc WHERE oid = target) IS DISTINCT FROM grants THEN
        RAISE EXCEPTION 'Unexpected permission change on %', target;
    END IF;
END $edit$;
