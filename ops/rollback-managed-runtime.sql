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
DROP FUNCTION managed_runtime.new_agent(uuid,text), managed_runtime.new_host(uuid,text,text,text);

-- The session guard and the foreign key on hosts touch authentication tables.
-- Take the entire set without queueing and release every lock on a missed attempt.
DO $locks$
DECLARE give_up timestamptz := clock_timestamp() + interval '1 second';
BEGIN
  LOOP
    BEGIN
      LOCK TABLE managed_runtime.hosts, managed_runtime.agents, chat.chat_members, identity.users,
        identity.gugu_devices, auth.users, auth.sessions IN ACCESS EXCLUSIVE MODE NOWAIT;
      EXIT;
    EXCEPTION WHEN lock_not_available THEN
      IF clock_timestamp() >= give_up THEN RAISE; END IF;
    END;
    PERFORM pg_sleep(0.03);
  END LOOP;
  IF EXISTS(SELECT FROM managed_runtime.hosts) THEN RAISE EXCEPTION 'Preserve registered hosts'; END IF;
  IF EXISTS (
    SELECT FROM pg_depend d
    WHERE d.refclassid='pg_proc'::regclass AND d.refobjid='managed_runtime.hide_account(text)'::regprocedure
      AND NOT (d.classid='pg_policy'::regclass AND d.objid IN (
        SELECT oid FROM pg_policy WHERE polrelid='identity.users'::regclass AND polname='runtime_not_a_contact'))
  ) THEN RAISE EXCEPTION 'Unexpected account visibility dependency'; END IF;
END $locks$;
-- Only this release's triggers may be removed with their functions.
DO $dependencies$
BEGIN
  IF EXISTS (
    WITH expected(fn,rel,name) AS (VALUES
      ('managed_runtime.refuse_session()'::regprocedure,'auth.sessions'::regclass,'managed_runtime_no_session'),
      ('managed_runtime.no_host_seat()'::regprocedure,'chat.chat_members'::regclass,'no_runtime_seat')
    )
    SELECT FROM pg_depend d
    LEFT JOIN pg_trigger t ON d.classid='pg_trigger'::regclass AND t.oid=d.objid
    WHERE d.refclassid='pg_proc'::regclass AND d.refobjid IN (SELECT fn FROM expected)
      AND NOT EXISTS (SELECT FROM expected e WHERE e.fn=d.refobjid AND e.rel=t.tgrelid AND e.name=t.tgname)
  ) THEN RAISE EXCEPTION 'Unexpected managed runtime trigger dependency'; END IF;
END $dependencies$;
DROP FUNCTION managed_runtime.refuse_session(),
    managed_runtime.no_host_seat() CASCADE;
DROP FUNCTION managed_runtime.hide_account(text) CASCADE;
DROP TABLE managed_runtime.agents,managed_runtime.hosts;
DROP SCHEMA managed_runtime;
DELETE FROM gugu_install.releases WHERE version='20261231160000_managed_runtime';
COMMIT;
