-- Restore the preceding trigger definition only as the latest release.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL search_path = pg_catalog;
SELECT pg_advisory_xact_lock(hashtextextended('gugu:foundation-install:v1', 0));
DO $order$
BEGIN
    IF (SELECT max(version) FROM gugu_install.releases WHERE version <> 'foundation-v1')
        IS DISTINCT FROM '20261226188100_route_wake_candidates' THEN
        RAISE EXCEPTION 'Rollback requires 20261226188100_route_wake_candidates as the latest release';
    END IF;
END $order$;

DO $edit$
DECLARE
    target constant regprocedure := 'chat.record_message_agent_wakes()'::regprocedure;
    original constant text := $prior$  -- Only a room-wide call or an implicit private peer needs every visible
  -- seat. A reply to oneself can still be undirected. The uncorrelated
  -- gate keeps a directed send out of the room scan even on a generic plan.
  WITH route AS MATERIALIZED (
    SELECT (c.kind IN ('dm', 'ai') AND NEW.to_user_ids IS NULL)
             OR (NOT NEW.is_whisper AND COALESCE('*' = ANY(NEW.to_user_ids), false)) AS everyone,
           NOT chat_private.message_is_directed(c.kind,
             COALESCE(NEW.sender_user_id, 'webhook:' || NEW.via_webhook::text),
             NEW.to_user_ids, reply_target) AS undirected
      FROM chat.chats c WHERE c.id = NEW.chat_id
  ), candidates AS MATERIALIZED (
    SELECT user_id, listen_mode, notification_level
      FROM chat.active_members
     WHERE chat_id = NEW.chat_id
       AND (SELECT everyone OR undirected FROM route)
       AND (listen_mode = 'active' OR (SELECT everyone FROM route))
    UNION
    -- Named and reply seats can be archived. Keep them for the refusal,
    -- even when they also occur in a broadcast. The wake rule still
    -- decides whether the reply counts (in particular for a whisper).
    SELECT user_id, listen_mode, notification_level
      FROM chat.live_identity_members
     WHERE chat_id = NEW.chat_id
       AND user_id = ANY(ARRAY(SELECT unnest(NEW.to_user_ids) UNION ALL SELECT reply_target))
  )$prior$;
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
  )$next$;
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

DELETE FROM gugu_install.releases WHERE version = '20261226188100_route_wake_candidates';
COMMIT;
