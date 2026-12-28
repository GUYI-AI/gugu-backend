-- A window already open is told when an account is disabled or enabled again. Its agents read offline from that moment
-- (20261226182000), yet nothing was pushed until the lease of the computer that ran them ran out.
--
-- One new function and its trigger on auth.users. Rollback in ops/rollback-disabled-account-presence-push.sql.
SET LOCAL lock_timeout = '5s';

-- @@@queued-not-pushed - this runs in the sign-in server's own transaction, and an account can have thousands of agents.
-- Pushing them here (agents x viewers) outlasted the request and left the account enabled, so only their computers are
-- queued: device-presence-fanout pushes the agents after the commit. An agent with no computer never shows online.
CREATE FUNCTION identity.account_agents_presence_changed() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER SET search_path TO ''
AS $function$
BEGIN
    INSERT INTO identity.pending_device_presence (device_id)
    SELECT DISTINCT u.device_id FROM identity.users u
     WHERE u.owner_user_id = NEW.id::text AND u.type = 'agent' AND u.removed_at IS NULL AND u.device_id IS NOT NULL;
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
        IS DISTINCT FROM (NEW.deleted_at IS NULL AND (NEW.banned_until IS NULL OR NEW.banned_until <= pg_catalog.now()))
        -- A ban that lapsed wrote nothing when it did; clearing it afterwards is still told.
        OR (OLD.banned_until IS NOT NULL AND NEW.banned_until IS NULL))
    EXECUTE FUNCTION identity.account_agents_presence_changed();
