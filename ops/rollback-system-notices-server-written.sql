-- Rollback of 20261225140000_system_notices_server_written.sql: the two functions as they were before it.
BEGIN;
SET LOCAL lock_timeout = '5s';
SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('gugu:foundation-install:v1', 0));
DO $order$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM gugu_install.releases WHERE version = '20261225140000_system_notices_server_written')
       OR EXISTS (SELECT 1 FROM gugu_install.releases WHERE version <> 'foundation-v1' AND version > '20261225140000_system_notices_server_written') THEN
        RAISE EXCEPTION '20261225140000_system_notices_server_written rollback requires its release and no later release';
    END IF;
END $order$;

CREATE OR REPLACE FUNCTION chat.messages_take_annotations() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO ''
    AS $$
DECLARE
    v_message text := pg_catalog.current_setting('chat.annotations_message', true);
    v_annotations text := pg_catalog.current_setting('chat.annotations', true);
BEGIN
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
    THEN RETURN NEW; END IF;
    -- Moving a row out of a DM cannot be used to edit around its old boundary.
    PERFORM chat_private.require_dm_friendship(OLD.chat_id);
  ELSIF NEW.sender_user_id IS NULL AND NEW.content_type = 'system' THEN
    -- Server notices are not person-to-person sends. Existing RLS still refuses
    -- an ordinary caller trying to forge a sender-less message.
    RETURN NEW;
  END IF;

  PERFORM chat_private.require_dm_friendship(NEW.chat_id);
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION chat_private.guard_human_dm_message() FROM PUBLIC, anon, authenticated, service_role;
DELETE FROM gugu_install.releases WHERE version = '20261225140000_system_notices_server_written';
COMMIT;
