-- Restore the preceding trigger definition only as the latest release.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL search_path = pg_catalog;
SELECT pg_advisory_xact_lock(hashtextextended('gugu:foundation-install:v1', 0));
DO $order$
BEGIN
    IF (SELECT max(version) FROM gugu_install.releases WHERE version <> 'foundation-v1')
        IS DISTINCT FROM '20261226187400_read_progress_before_line_lock' THEN
        RAISE EXCEPTION 'Rollback requires 20261226187400_read_progress_before_line_lock as the latest release';
    END IF;
END $order$;

DO $edit$
DECLARE
    target constant regprocedure := 'chat.publish_membership_revision()'::regprocedure;
    original constant text := $prior$    target_user_id TEXT;
    read_only_change boolean;
BEGIN
    IF TG_OP = 'UPDATE'
       AND (NEW.role, NEW.listen_mode, NEW.chat_id, NEW.user_id)
           IS DISTINCT FROM (OLD.role, OLD.listen_mode, OLD.chat_id, OLD.user_id) THEN
      RETURN NEW;
    END IF;
    IF TG_OP = 'UPDATE' THEN
      read_only_change := NEW.last_read_seq IS DISTINCT FROM OLD.last_read_seq
         AND (to_jsonb(NEW) - ARRAY['last_read_seq', 'is_marked_unread', 'version', 'updated_at'])
             IS NOT DISTINCT FROM
             (to_jsonb(OLD) - ARRAY['last_read_seq', 'is_marked_unread', 'version', 'updated_at']);
      IF read_only_change AND NEW.last_read_seq > OLD.last_read_seq
         AND NEW.is_marked_unread IS NOT DISTINCT FROM OLD.is_marked_unread
         AND EXISTS (SELECT 1 FROM identity.users u WHERE u.id = NEW.user_id AND u.type = 'agent') THEN
        RETURN NEW;
      END IF;
    END IF;
    PERFORM chat.lock_chat_revision_recipients(target_chat_id, ARRAY[affected_user_id]);
    IF TG_OP = 'UPDATE' THEN
      IF read_only_change THEN RETURN NEW; END IF;$prior$;
    replacement constant text := $next$    target_user_id TEXT;
BEGIN
    IF TG_OP = 'UPDATE'
       AND (NEW.role, NEW.listen_mode, NEW.chat_id, NEW.user_id)
           IS DISTINCT FROM (OLD.role, OLD.listen_mode, OLD.chat_id, OLD.user_id) THEN
      RETURN NEW;
    END IF;
    PERFORM chat.lock_chat_revision_recipients(target_chat_id, ARRAY[affected_user_id]);
    IF TG_OP = 'UPDATE' THEN
      IF NEW.last_read_seq IS DISTINCT FROM OLD.last_read_seq
         AND (to_jsonb(NEW) - ARRAY['last_read_seq', 'is_marked_unread', 'version', 'updated_at'])
             IS NOT DISTINCT FROM
             (to_jsonb(OLD) - ARRAY['last_read_seq', 'is_marked_unread', 'version', 'updated_at']) THEN
        RETURN NEW;
      END IF;$next$;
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

DELETE FROM gugu_install.releases WHERE version = '20261226187400_read_progress_before_line_lock';
COMMIT;
