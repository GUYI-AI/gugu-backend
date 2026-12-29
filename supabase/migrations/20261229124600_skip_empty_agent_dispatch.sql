-- messages_c_record_agent_admission freezes the eligible agents before
-- messages_enqueue_agent_deliver_device_command runs on the same inserted row.
-- Without a wake the existing per-agent EXISTS cannot match any device.
SET LOCAL search_path = pg_catalog;

DO $edit$
DECLARE
    target constant regprocedure := 'chat.enqueue_agent_deliver_device_command()'::regprocedure;
    def text := pg_get_functiondef(target);
    marker constant text := '     v_reply_target := chat.message_reply_routing_target(NEW.reply_to_message_id);';
    guard constant text := $guard$     IF NOT EXISTS (SELECT FROM chat.message_agent_wakes WHERE message_id = NEW.id) THEN
         RETURN NEW;
     END IF;

$guard$;
BEGIN
    IF length(def) - length(replace(def, marker, '')) <> length(marker)
       OR strpos(def, 'w.message_id = NEW.id AND w.agent_user_id = u.id') = 0
       OR strpos(def, guard) > 0 THEN
        RAISE EXCEPTION 'Unexpected device dispatch trigger definition';
    END IF;
    EXECUTE replace(def, marker, guard || marker);
END $edit$;
