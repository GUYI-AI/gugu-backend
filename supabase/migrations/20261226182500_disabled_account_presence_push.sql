-- A window already open is told when an account is disabled or enabled again. Its agents read offline from that moment
-- (20261226182000), yet nothing was pushed until the lease of the computer that ran them ran out.
--
-- One new function and its trigger on auth.users. Rollback in ops/rollback-disabled-account-presence-push.sql.
SET LOCAL lock_timeout = '5s';

CREATE FUNCTION identity.account_agents_presence_changed() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER SET search_path TO ''
AS $function$
BEGIN
    PERFORM identity.fan_agent_presence_to_viewers(u.id, identity.build_agent_presence_payload(u.id))
       FROM identity.users u
      WHERE u.owner_user_id = NEW.id::text AND u.type = 'agent' AND u.removed_at IS NULL
      ORDER BY u.id;
    RETURN NULL;
END $function$;
REVOKE ALL ON FUNCTION identity.account_agents_presence_changed() FROM PUBLIC, anon, authenticated, service_role;

-- @@@auth-lock - requests take the sign-in tables and the locks an installation holds in other orders, so never queue for
-- them: try without waiting for at most a second, then fail the installation (55P03) so that it is run again. The table
-- stays locked until the commit, so this comes last and nothing slow follows.
DO $auth$
DECLARE give_up timestamptz := pg_catalog.clock_timestamp() + interval '1 second';
BEGIN
    LOOP
        BEGIN
            LOCK TABLE auth.users IN SHARE ROW EXCLUSIVE MODE NOWAIT;
            EXIT;
        EXCEPTION WHEN lock_not_available THEN
            IF pg_catalog.clock_timestamp() >= give_up THEN RAISE; END IF;
        END;
        PERFORM pg_catalog.pg_sleep(0.03);
    END LOOP;
END $auth$;
CREATE TRIGGER agents_presence_account_access AFTER UPDATE OF banned_until, deleted_at ON auth.users
    FOR EACH ROW WHEN (
        (OLD.deleted_at IS NULL AND (OLD.banned_until IS NULL OR OLD.banned_until <= pg_catalog.now()))
        IS DISTINCT FROM (NEW.deleted_at IS NULL AND (NEW.banned_until IS NULL OR NEW.banned_until <= pg_catalog.now())))
    EXECUTE FUNCTION identity.account_agents_presence_changed();
