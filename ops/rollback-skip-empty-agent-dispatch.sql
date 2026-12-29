-- Remove just the empty-set check, preserving the per-agent eligibility checks.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL search_path = pg_catalog;
SELECT pg_advisory_xact_lock(hashtextextended('gugu:foundation-install:v1', 0));
DO $order$
BEGIN
    IF (SELECT max(version) FROM gugu_install.releases WHERE version <> 'foundation-v1')
        IS DISTINCT FROM '20261229124600_skip_empty_agent_dispatch' THEN
        RAISE EXCEPTION 'Device dispatch rollback requires its release and no later release';
    END IF;
END $order$;

DO $edit$
DECLARE
    target constant regprocedure := 'chat.enqueue_agent_deliver_device_command()'::regprocedure;
    def text := pg_get_functiondef(target);
    guard constant text := $guard$     IF NOT EXISTS (SELECT FROM chat.message_agent_wakes WHERE message_id = NEW.id) THEN
         RETURN NEW;
     END IF;

$guard$;
BEGIN
    IF length(def) - length(replace(def, guard, '')) <> length(guard) THEN
        RAISE EXCEPTION 'Unexpected device dispatch trigger definition';
    END IF;
    EXECUTE replace(def, guard, '');
END $edit$;

DELETE FROM gugu_install.releases WHERE version = '20261229124600_skip_empty_agent_dispatch';
COMMIT;
