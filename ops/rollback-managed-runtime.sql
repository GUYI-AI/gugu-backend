BEGIN;
SET LOCAL lock_timeout='5s';
SET LOCAL search_path=pg_catalog;
SELECT pg_advisory_xact_lock(hashtextextended('gugu:foundation-install:v1',0));
DO $$ BEGIN
  IF (SELECT max(version) FROM gugu_install.releases WHERE version<>'foundation-v1') IS DISTINCT FROM '20261231160000_managed_runtime'
    THEN RAISE EXCEPTION 'Rollback requires 20261231160000_managed_runtime as latest release'; END IF;
END $$;
DO $$ BEGIN
  IF EXISTS(SELECT FROM managed_runtime.hosts) THEN RAISE EXCEPTION 'Preserve registered hosts'; END IF;
  EXECUTE replace(pg_get_functiondef('identity.account_session_is_valid(uuid,text)'::regprocedure),
    'IF managed_runtime.hide_account(p_account::text) OR NOT identity.account_is_enabled(p_account) THEN',
    'IF NOT identity.account_is_enabled(p_account) THEN');
END $$;
GRANT EXECUTE ON FUNCTION identity.account_session_is_valid(uuid,text) TO service_role;
DROP TRIGGER managed_runtime_no_session ON auth.sessions;
DROP TRIGGER no_runtime_seat ON chat.chat_members;
DROP POLICY runtime_not_a_contact ON identity.users;
DROP FUNCTION managed_runtime.new_agent(uuid,text), managed_runtime.new_host(uuid,text,text,text),
 managed_runtime.refuse_session(),managed_runtime.no_host_seat(),managed_runtime.hide_account(text);
DROP TABLE managed_runtime.agents,managed_runtime.hosts;
DROP SCHEMA managed_runtime;
DELETE FROM gugu_install.releases WHERE version='20261231160000_managed_runtime';
COMMIT;
