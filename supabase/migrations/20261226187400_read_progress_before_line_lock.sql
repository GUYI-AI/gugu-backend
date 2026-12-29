-- A person's first named call can create a personal_list_calls row concurrently
-- with the read. Keep those writes ordered on the conversation line.
-- chat.message_call_rows only records personal calls for humans. An agent's
-- pure advance already holds its seat and publishes no membership revision.
-- Its read broadcast, per-message receipts and wait cleanup still run.
-- Rollback in ops/rollback-read-progress-before-line-lock.sql.
SET LOCAL search_path = pg_catalog;

DO $edit$
DECLARE
    target constant regprocedure := 'chat.publish_membership_revision()'::regprocedure;
    original constant text := $prior$    target_user_id TEXT;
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
      END IF;$prior$;
    replacement constant text := $next$    target_user_id TEXT;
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
      IF read_only_change THEN RETURN NEW; END IF;$next$;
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
