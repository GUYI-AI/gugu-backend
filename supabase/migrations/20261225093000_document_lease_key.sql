-- The links the attachments function signs for released clients' text documents (_shared/legacy-document-lease.ts) get a
-- key of their own: 32 random bytes made here, in Vault. A
-- signature must not derive from a value that can be a public default, as an API key's can.
-- Install before deploying the functions that read it. Rollback: ops/rollback-document-lease-key.sql
SET LOCAL lock_timeout = '5s';

DO $$
BEGIN
  IF NOT EXISTS (SELECT FROM vault.secrets WHERE name = 'legacy_document_lease_key') THEN
    PERFORM vault.create_secret(encode(extensions.gen_random_bytes(32), 'hex'), 'legacy_document_lease_key');
  END IF;
END
$$;

CREATE FUNCTION chat.legacy_document_lease_key()
RETURNS text
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path TO ''
AS $$
    SELECT decrypted_secret FROM vault.decrypted_secrets WHERE name = 'legacy_document_lease_key';
$$;

REVOKE ALL ON FUNCTION chat.legacy_document_lease_key() FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION chat.legacy_document_lease_key() TO service_role;
