-- Remove just the empty-set check, preserving the per-agent eligibility checks.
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
