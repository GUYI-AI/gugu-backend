-- The database calls attachments/gc with a key of its own: 32 random bytes made here, in Vault, which the function reads
-- back to compare. It used to be a copy of the service key, compared with the function's own: on Supabase Cloud those can
-- be two different keys, and cleanup was then refused.
-- Install before deploying the functions. Until they are, each call is answered 401 before it claims anything, and the
-- ten-minute job asks again. Rollback: ops/rollback-attachment-gc-key.sql
SET LOCAL lock_timeout = '5s';

DO $$
DECLARE
  v_id uuid := (SELECT id FROM vault.secrets WHERE name = 'attachments_gc_key');
  v_key text := encode(extensions.gen_random_bytes(32), 'hex');
BEGIN
  IF v_id IS NULL THEN PERFORM vault.create_secret(v_key, 'attachments_gc_key');
  ELSE PERFORM vault.update_secret(v_id, v_key); END IF;
END
$$;

CREATE FUNCTION chat.file_blob_gc_key()
RETURNS text
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path TO ''
AS $$
    SELECT decrypted_secret FROM vault.decrypted_secrets WHERE name = 'attachments_gc_key';
$$;

REVOKE ALL ON FUNCTION chat.file_blob_gc_key() FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION chat.file_blob_gc_key() TO service_role;

-- p_key is accepted and ignored, on purpose. Deployment tooling pins this exact signature, and between this migration and
-- the new functions the previous ones still send the service key here: storing it would undo the key made above.
CREATE OR REPLACE FUNCTION chat.configure_file_blob_gc(p_endpoint text, p_key text, p_enabled boolean, p_batch_limit integer) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $_$
DECLARE c chat.file_blob_gc_control%ROWTYPE; secret_id uuid;
BEGIN
  IF p_enabled IS NULL OR p_batch_limit IS NULL OR p_batch_limit NOT IN (5,50)
     OR p_endpoint IS NULL OR p_endpoint !~ '^https?://[^[:space:]?#]+/functions/v1/attachments/gc$' THEN
    RAISE EXCEPTION 'Invalid attachment GC configuration';
  END IF;
  SELECT * INTO STRICT c FROM chat.file_blob_gc_control WHERE singleton FOR UPDATE;
  IF p_enabled AND c.run_token IS NOT NULL THEN
    RAISE EXCEPTION 'Attachment GC has an active consumer';
  END IF;
  SELECT id INTO secret_id FROM vault.secrets WHERE name='attachments_gc_url';
  IF secret_id IS NULL THEN PERFORM vault.create_secret(p_endpoint,'attachments_gc_url');
  ELSE PERFORM vault.update_secret(secret_id,p_endpoint); END IF;
  -- Both must decrypt, or nothing is written and the consumer stays closed.
  IF NOT EXISTS(SELECT 1 FROM vault.decrypted_secrets WHERE name='attachments_gc_url' AND decrypted_secret=p_endpoint)
     OR NULLIF(chat.file_blob_gc_key(),'') IS NULL THEN
    RAISE EXCEPTION 'Attachment GC configuration is unavailable';
  END IF;
  UPDATE chat.file_blob_gc_control SET enabled=p_enabled,batch_limit=p_batch_limit,
    run_permitted=CASE WHEN p_enabled THEN run_permitted ELSE false END,configured_at=clock_timestamp()
    WHERE singleton;
  RETURN chat.file_blob_gc_control_status();
END $_$;

COMMENT ON FUNCTION chat.configure_file_blob_gc(text, text, boolean, integer) IS 'Sets the cleanup address and switch. p_key is ignored: the key is the random one in Vault (chat.file_blob_gc_key). The parameter stays because deployment tooling pins this signature and functions deployed before 20261225100000 still send the service key.';
