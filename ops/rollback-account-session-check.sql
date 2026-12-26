-- Rollback of 20261225135500_account_session_check.sql: identity.user_is_live and chat.files_authorize as before it, its
-- triggers and functions dropped, and PostgREST's pre-request reset if it is still this release's. A gate an extension
-- set itself is kept; an extension whose gate or triggers call these functions rolls back first.
-- Two transactions. The first restores the two functions and resets the pre-request; the second, a second later, drops
-- what the release added, so a request already running never finds one of them gone. If the second ends with 55P03,
-- nothing of it happened: run the whole file again (the first can run any number of times).
BEGIN;
SET LOCAL lock_timeout = '5s';
SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('gugu:foundation-install:v1', 0));
DO $order$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM gugu_install.releases WHERE version = '20261225135500_account_session_check')
       OR EXISTS (SELECT 1 FROM gugu_install.releases WHERE version <> 'foundation-v1' AND version > '20261225135500_account_session_check') THEN
        RAISE EXCEPTION '20261225135500_account_session_check rollback requires its release and no later release';
    END IF;
END $order$;

DO $gate$
BEGIN
    IF EXISTS (SELECT 1 FROM pg_catalog.pg_db_role_setting s, pg_catalog.unnest(s.setconfig) c
        WHERE s.setrole = 'authenticator'::regrole AND c = 'pgrst.db_pre_request=identity.request_gate') THEN
        ALTER ROLE authenticator RESET pgrst.db_pre_request;
    END IF;
END $gate$;
NOTIFY pgrst, 'reload config';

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
    RETURN hooks.principal_live(owner_id::uuid);
  END IF;
  RETURN true;
END $_$;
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
  RETURN QUERY SELECT f.*, policy.session_required FROM chat.files_authorize(p_item_id,p_user_id,p_as_user_id) f;
END $_$;
COMMIT;

-- PostgREST reloads its configuration, and requests that began before the commit finish.
SELECT pg_catalog.pg_sleep(1);

BEGIN;
SET LOCAL lock_timeout = '5s';
SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('gugu:foundation-install:v1', 0));
DO $order$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM gugu_install.releases WHERE version = '20261225135500_account_session_check')
       OR EXISTS (SELECT 1 FROM gugu_install.releases WHERE version <> 'foundation-v1' AND version > '20261225135500_account_session_check') THEN
        RAISE EXCEPTION '20261225135500_account_session_check rollback requires its release and no later release';
    END IF;
END $order$;

DO $first$
BEGIN
    IF EXISTS (SELECT 1 FROM pg_catalog.pg_db_role_setting s, pg_catalog.unnest(s.setconfig) c
        WHERE s.setrole = 'authenticator'::regrole AND c = 'pgrst.db_pre_request=identity.request_gate')
       OR EXISTS (SELECT 1 FROM pg_catalog.pg_proc WHERE oid = 'chat.files_authorize(uuid,text,text,text)'::regprocedure
        AND prosrc LIKE '%account_session_is_valid%') THEN
        RAISE EXCEPTION 'the first part of this rollback did not commit: run the whole file again';
    END IF;
END $first$;

DROP FUNCTION identity.request_gate();
DROP FUNCTION identity.account_session_is_valid(uuid, text);
DROP FUNCTION identity.account_is_enabled(uuid);

-- @@@drop-through-the-function - on Supabase, DROP TRIGGER on any table locks every auth table; dropping the function
-- with CASCADE locks only the tables that carry it (here auth.users and auth.sessions, and nothing else carries it).
-- It comes last so they are held briefly.
-- Never queue for them: try without waiting for at most a second, then end with nothing changed (55P03); run it again.
DO $auth$
DECLARE give_up timestamptz := pg_catalog.clock_timestamp() + interval '1 second';
BEGIN
    LOOP
        BEGIN
            LOCK TABLE auth.users, auth.sessions IN ACCESS EXCLUSIVE MODE NOWAIT;
            EXIT;
        EXCEPTION WHEN lock_not_available THEN
            IF pg_catalog.clock_timestamp() >= give_up THEN RAISE; END IF;
        END;
        PERFORM pg_catalog.pg_sleep(0.03);
    END LOOP;
END $auth$;
DROP FUNCTION chat.files_notify_access_change() CASCADE;

DELETE FROM gugu_install.releases WHERE version = '20261225135500_account_session_check';
NOTIFY pgrst, 'reload schema';
COMMIT;
