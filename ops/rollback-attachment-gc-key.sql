-- Reverses 20261225100000_attachment_gc_key. In this order:
--   1. Deploy the previous functions. The current ones read the key this file's DROP takes away.
--   2. Run this file.
--   3. By hand: POST attachments/gc-status with the service key, then POST attachments/gc-configure with the enabled and
--      batch_limit it reports. The previous functions compare the database's call with the service key, and this is what
--      puts it back into Vault. A call made before step 2, as a deployment may make, does not: this release ignores it.
-- Between 1 and 3 the cleanup job is answered 401. Nothing is claimed, and the ten-minute job goes on after 3.
BEGIN;
SET LOCAL lock_timeout = '5s';
SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('gugu:foundation-install:v1', 0));
DO $order$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM gugu_install.releases WHERE version = '20261225100000_attachment_gc_key')
       OR EXISTS (SELECT 1 FROM gugu_install.releases WHERE version <> 'foundation-v1' AND version > '20261225100000_attachment_gc_key') THEN
        RAISE EXCEPTION '20261225100000_attachment_gc_key rollback requires its release and no later release';
    END IF;
END $order$;
DROP FUNCTION chat.file_blob_gc_key();
CREATE OR REPLACE FUNCTION chat.configure_file_blob_gc(p_endpoint text, p_key text, p_enabled boolean, p_batch_limit integer) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $_$
DECLARE c chat.file_blob_gc_control%ROWTYPE; secret_id uuid;
BEGIN
  IF p_enabled IS NULL OR p_batch_limit IS NULL OR p_batch_limit NOT IN (5,50)
     OR p_endpoint IS NULL OR p_endpoint !~ '^https?://[^[:space:]?#]+/functions/v1/attachments/gc$'
     OR NULLIF(btrim(p_key),'') IS NULL THEN RAISE EXCEPTION 'Invalid attachment GC configuration'; END IF;
  SELECT * INTO STRICT c FROM chat.file_blob_gc_control WHERE singleton FOR UPDATE;
  IF p_enabled AND c.run_token IS NOT NULL THEN
    RAISE EXCEPTION 'Attachment GC has an active consumer';
  END IF;
  -- The deployment trust gate must pass before this capability is called.
  -- Existing ciphertext is never returned to the caller.
  SELECT id INTO secret_id FROM vault.secrets WHERE name='attachments_gc_url';
  IF secret_id IS NULL THEN PERFORM vault.create_secret(p_endpoint,'attachments_gc_url');
  ELSE PERFORM vault.update_secret(secret_id,p_endpoint); END IF;
  SELECT id INTO secret_id FROM vault.secrets WHERE name='attachments_gc_key';
  IF secret_id IS NULL THEN PERFORM vault.create_secret(p_key,'attachments_gc_key');
  ELSE PERFORM vault.update_secret(secret_id,p_key); END IF;
  -- Verify encrypt/decrypt availability inside the server, returning a boolean
  -- only. A failed check rolls back both writes and never opens the consumer.
  IF NOT EXISTS(SELECT 1 FROM vault.decrypted_secrets WHERE name='attachments_gc_url' AND decrypted_secret=p_endpoint)
     OR NOT EXISTS(SELECT 1 FROM vault.decrypted_secrets WHERE name='attachments_gc_key' AND decrypted_secret=p_key) THEN
    RAISE EXCEPTION 'Attachment GC configuration is unavailable';
  END IF;
  UPDATE chat.file_blob_gc_control SET enabled=p_enabled,batch_limit=p_batch_limit,
    run_permitted=CASE WHEN p_enabled THEN run_permitted ELSE false END,configured_at=clock_timestamp()
    WHERE singleton;
  RETURN chat.file_blob_gc_control_status();
END $_$;
COMMENT ON FUNCTION chat.configure_file_blob_gc(text, text, boolean, integer) IS NULL;
DELETE FROM gugu_install.releases WHERE version = '20261225100000_attachment_gc_key';
COMMIT;
