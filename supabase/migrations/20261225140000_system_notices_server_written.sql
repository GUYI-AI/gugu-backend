-- System notices are written by the server, and keep the text it wrote.
--
-- The one notice a client writes is an agent's failed reply, said as the agent by the host that runs it: its marker is
-- turn-failure:<this message's id>:<reason>. The reasons are the clients' AGENT_FAILURE_REASONS: a new one is added here
-- before a client sends it.
--
-- Both checks go into functions that chat.messages already runs, so installing this waits for no table and a send in
-- progress is not held up. Notices already stored stay as they are; one whose sender's account is erased later is shown
-- as an ordinary message.
-- Rollback: ops/rollback-system-notices-server-written.sql
CREATE OR REPLACE FUNCTION chat.messages_take_annotations() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO ''
    AS $$
DECLARE
    v_message text := pg_catalog.current_setting('chat.annotations_message', true);
    v_annotations text := pg_catalog.current_setting('chat.annotations', true);
BEGIN
    -- @@@system-notice-writer - this function runs as whoever inserts, so it is where a signed-in user's own insert can be
    -- told from the server's. Its name says only the other thing it does.
    -- Whose agent the sender is, the INSERT policy decides after it.
    IF NEW.content_type = 'system' AND current_user = 'authenticated' AND NOT COALESCE(
        NEW.sender_user_id <> auth.uid()::text
        AND NEW.client_message_id = ANY (ARRAY(
            SELECT 'turn-failure:' || NEW.id || ':' || reason
              FROM pg_catalog.unnest(ARRAY[
                'fiveHourQuota', 'weeklyQuota', 'monthlyQuota', 'creditsQuota', 'quota', 'rateLimited', 'modelUnavailable',
                'authentication', 'network', 'timeout', 'generic', 'notAdmitted', 'undelivered', 'appUnavailable',
                'outcomeUnknown', 'deliveryRejected']) reason)), false) THEN
        RAISE EXCEPTION 'System notices are written by the server' USING ERRCODE = '42501', HINT = 'system_notice_server_only';
    END IF;
    -- Only the message the caller named; rows inserted by other triggers on the way have other ids.
    IF v_message IS NOT NULL AND v_message <> '' AND v_message = NEW.id AND v_annotations IS NOT NULL AND v_annotations <> '' THEN
        NEW.annotations := v_annotations::jsonb;
    END IF;
    RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION chat.messages_take_annotations() FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION chat_private.guard_human_dm_message() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    -- Only user-facing body edits are new communication here. Existing column
    -- grants and private entrypoints still own routing/attachment locators.
    -- In particular do not block a settled blob rewrite, identity redaction,
    -- retraction, or personal/global deletion of an existing historical row.
    IF ROW(NEW.content, NEW.content_type, NEW.encrypted_content, NEW.encryption_key_id)
       IS NOT DISTINCT FROM
       ROW(OLD.content, OLD.content_type, OLD.encrypted_content, OLD.encryption_key_id)
    THEN
      -- A failed reply whose agent is gone with its account stays as an ordinary message of a sender who is gone.
      IF NEW.sender_user_id IS NULL AND OLD.sender_user_id IS NOT NULL AND OLD.content_type = 'system'
         AND chat_private.is_turn_failure(OLD.client_message_id) THEN
        NEW.content_type := 'text';
      END IF;
      RETURN NEW;
    END IF;
    IF OLD.content_type = 'system' THEN
      RAISE EXCEPTION 'A system notice keeps the text it was written with' USING ERRCODE = '42501', HINT = 'system_notice_server_only';
    END IF;
    -- Moving a row out of a DM cannot be used to edit around its old boundary.
    PERFORM chat_private.require_dm_friendship(OLD.chat_id);
  ELSIF NEW.sender_user_id IS NULL AND NEW.content_type = 'system' THEN
    -- Server notices are not person-to-person sends. The INSERT policy takes a
    -- message without a sender from the server only.
    RETURN NEW;
  END IF;

  PERFORM chat_private.require_dm_friendship(NEW.chat_id);
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION chat_private.guard_human_dm_message() FROM PUBLIC, anon, authenticated, service_role;
