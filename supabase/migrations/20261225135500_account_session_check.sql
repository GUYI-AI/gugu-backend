-- One account check for every account: the account can be used, and the sign-in the request was made with still exists.
--
-- identity.account_is_enabled(account)              the Auth account exists, is not deleted and is not banned.
-- identity.account_session_is_valid(account, sid)   enabled, and a token naming a sign-in names a live one of its own.
--                                                   A token naming none is signed only by a service holding the key.
-- identity.request_gate()                           PostgREST asks the second question before every request and answers
--                                                   401, on which a client renews its token or returns to sign-in.
-- The file service asks the same question (chat.files_authorize) and is told to recheck open documents when a sign-in
-- ends or an account is banned or deleted. A gate an extension already set on this installation is kept.
-- Rollback: ops/rollback-account-session-check.sql
SET LOCAL lock_timeout = '5s';

CREATE FUNCTION identity.account_is_enabled(p_account uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO ''
AS $$
    SELECT EXISTS (SELECT 1 FROM auth.users u WHERE u.id = p_account AND u.deleted_at IS NULL
        AND (u.banned_until IS NULL OR u.banned_until <= now()))
$$;
REVOKE ALL ON FUNCTION identity.account_is_enabled(uuid) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION identity.account_is_enabled(uuid) TO service_role;

CREATE FUNCTION identity.account_session_is_valid(p_account uuid, p_session text) RETURNS boolean
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path TO ''
AS $$
BEGIN
    IF NOT identity.account_is_enabled(p_account) THEN RETURN false; END IF;
    IF p_session IS NULL THEN RETURN true; END IF;
    IF p_session !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN RETURN false; END IF;
    RETURN EXISTS (SELECT 1 FROM auth.sessions s WHERE s.id = p_session::uuid AND s.user_id = p_account
        AND (s.not_after IS NULL OR s.not_after > now()));
END $$;
REVOKE ALL ON FUNCTION identity.account_session_is_valid(uuid, text) FROM PUBLIC, anon, authenticated, service_role;

CREATE FUNCTION identity.request_gate() RETURNS void
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path TO ''
AS $$
DECLARE actor uuid := auth.uid();
BEGIN
    -- No subject: the anonymous key and the service key.
    IF actor IS NULL OR identity.account_session_is_valid(actor, auth.jwt() ->> 'session_id') THEN RETURN; END IF;
    -- PostgREST answers this as HTTP 401. The code is the one it uses for an expired token, which every released client
    -- already answers by renewing the token; the sign-in server then says why it will not renew it.
    RAISE SQLSTATE 'PGRST' USING
        MESSAGE = '{"code":"PGRST303","message":"Sign-in is no longer valid","details":null,"hint":null}',
        DETAIL = '{"status":401,"headers":{}}';
END $$;
REVOKE ALL ON FUNCTION identity.request_gate() FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION identity.request_gate() TO anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION identity.user_is_live(p_user_id text) RETURNS boolean
    LANGUAGE plpgsql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $_$
DECLARE owner_id text; item identity.users;
BEGIN
  SELECT * INTO item FROM identity.users WHERE id=p_user_id;
  IF NOT FOUND OR item.removed_at IS NOT NULL THEN RETURN false; END IF;
  owner_id:=CASE WHEN item.type='agent' THEN item.owner_user_id ELSE item.id END;
  IF owner_id~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
    -- A banned or deleted account is not live, nor are its agents. An identity with no sign-in account has nothing to
    -- ban: removed_at alone decides it.
    -- Asked here in full: this runs once per row, and a call to account_is_enabled cannot be inlined.
    IF EXISTS (SELECT 1 FROM auth.users u WHERE u.id=owner_id::uuid AND (u.deleted_at IS NOT NULL OR u.banned_until>now())) THEN
      RETURN false;
    END IF;
    RETURN hooks.principal_live(owner_id::uuid);
  END IF;
  RETURN true;
END $_$;
-- Replacing a function takes EXECUTE from authenticated (the DDL trigger); the other grants stay as they were.
GRANT EXECUTE ON FUNCTION identity.user_is_live(text) TO authenticated;

CREATE OR REPLACE FUNCTION chat.files_authorize(p_item_id uuid, p_user_id text, p_as_user_id text, p_auth_session text) RETURNS TABLE(chat_id text, epoch integer, content_type text, kind text, actor_id text, actor_name text, team_session_required boolean)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $_$
DECLARE actor uuid; policy record;
BEGIN
  IF p_user_id!~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN RETURN; END IF;
  actor:=p_user_id::uuid;
  SELECT * INTO STRICT policy FROM hooks.file_session(actor, p_auth_session);
  IF policy.allowed IS NULL OR policy.session_required IS NULL THEN
    RAISE EXCEPTION 'hooks.file_session must return non-null flags' USING ERRCODE = '22004';
  END IF;
  IF NOT policy.allowed THEN RETURN; END IF;
  -- No sign-in named: a service's read as one of its users, which may be an agent with no sign-in account of its own.
  -- The rule below refuses it when that user, or the agent's owner, is banned or deleted.
  IF p_auth_session IS NOT NULL AND NOT identity.account_session_is_valid(actor, p_auth_session) THEN RETURN; END IF;
  RETURN QUERY SELECT f.*, policy.session_required FROM chat.files_authorize(p_item_id,p_user_id,p_as_user_id) f;
END $_$;

CREATE FUNCTION chat.files_notify_access_change() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO ''
AS $$
BEGIN
    -- The file service rechecks every open document on this channel; equal payloads collapse per transaction.
    PERFORM pg_catalog.pg_notify('files_member_removed', 'account_access_changed');
    RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION chat.files_notify_access_change() FROM PUBLIC, anon, authenticated, service_role;

DO $gate$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_db_role_setting s, pg_catalog.unnest(s.setconfig) c
        WHERE s.setrole = 'authenticator'::regrole AND c LIKE 'pgrst.db\_pre\_request=%') THEN
        ALTER ROLE authenticator SET pgrst.db_pre_request = 'identity.request_gate';
    END IF;
END $gate$;
NOTIFY pgrst, 'reload config';

-- @@@auth-lock - requests take the sign-in tables and the locks an installation holds in other orders, so never queue for
-- them: try without waiting, both or neither, for at most a second, then fail the installation (55P03) so that it is run
-- again. These stay locked until the commit, so this comes last and nothing slow follows.
DO $auth$
DECLARE give_up timestamptz := pg_catalog.clock_timestamp() + interval '1 second';
BEGIN
    LOOP
        BEGIN
            LOCK TABLE auth.users, auth.sessions IN SHARE ROW EXCLUSIVE MODE NOWAIT;
            EXIT;
        EXCEPTION WHEN lock_not_available THEN
            IF pg_catalog.clock_timestamp() >= give_up THEN RAISE; END IF;
        END;
        PERFORM pg_catalog.pg_sleep(0.03);
    END LOOP;
END $auth$;
CREATE TRIGGER files_account_access_changed AFTER UPDATE OF banned_until, deleted_at ON auth.users
    FOR EACH ROW WHEN (OLD.banned_until IS DISTINCT FROM NEW.banned_until OR OLD.deleted_at IS DISTINCT FROM NEW.deleted_at)
    EXECUTE FUNCTION chat.files_notify_access_change();
CREATE TRIGGER files_sign_in_ended AFTER DELETE ON auth.sessions
    FOR EACH ROW EXECUTE FUNCTION chat.files_notify_access_change();
