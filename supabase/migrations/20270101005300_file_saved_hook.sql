-- A person saving a file, as against looking at it. The same request asks for the link to both, so the client marks it
-- when the person is keeping the file, and the attachments function then tells hooks.file_saved. Nothing listens until an
-- extension replaces the hook. A hook that fails, or waits more than 200ms for a lock, leaves the download as it is.
-- Rollback: ops/rollback-file-saved-hook.sql
SET LOCAL lock_timeout = '5s';

CREATE FUNCTION hooks.file_saved(p_user_id text, p_ref jsonb) RETURNS void
LANGUAGE sql SET search_path TO 'pg_catalog'
AS $$ SELECT NULL::void $$;
REVOKE ALL ON FUNCTION hooks.file_saved(text, jsonb) FROM PUBLIC, anon, authenticated, service_role;

CREATE FUNCTION chat.file_saved(p_user_id text, p_ref jsonb) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO '' SET lock_timeout TO '200ms'
AS $$
BEGIN
    PERFORM hooks.file_saved(p_user_id, p_ref);
EXCEPTION WHEN OTHERS THEN
    -- The error's own text may carry account data, so only its code is logged.
    RAISE LOG 'hooks.file_saved failed (SQLSTATE %)', SQLSTATE;
END;
$$;
REVOKE ALL ON FUNCTION chat.file_saved(text, jsonb) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION chat.file_saved(text, jsonb) TO service_role;
SELECT identity.rate_limit('chat.file_saved', 'default');

NOTIFY pgrst, 'reload schema';
