-- Do not silently put a managed agent back on the legacy queue.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL search_path = pg_catalog;
SELECT pg_advisory_xact_lock(hashtextextended('gugu:foundation-install:v1', 0));
DO $order$
BEGIN
    IF (SELECT max(version) FROM gugu_install.releases WHERE version <> 'foundation-v1')
        IS DISTINCT FROM '20261231160400_managed_groups' THEN
        RAISE EXCEPTION 'Rollback requires 20261231160400_managed_groups as the latest release';
    END IF;
    IF EXISTS (SELECT FROM managed_runtime.agents) THEN
        RAISE EXCEPTION 'Retire managed identities before removing the managed group guards';
    END IF;
END $order$;

DO $managed$
DECLARE
    topic regprocedure := 'chat.enroll_topic_agent_owner()'::regprocedure;
    delivery regprocedure := 'chat.enqueue_agent_deliver_device_command()'::regprocedure;
    first text := pg_get_functiondef(topic);
    second text := pg_get_functiondef(delivery);
    marker text := '    -- Lock the existing source seat:';
    admitted text := '          WHERE w.message_id = NEW.id';
    clause text := $sql$    IF EXISTS (SELECT 1 FROM managed_runtime.agents WHERE agent_id=NEW.user_id) THEN
        PERFORM 1 FROM chat.active_members m
          WHERE m.chat_id=v_topic.source_chat_id AND m.user_id=NEW.user_id FOR KEY SHARE OF m;
        IF NOT FOUND THEN RAISE EXCEPTION 'managed_source_seat_required' USING ERRCODE='42501'; END IF;
        RETURN NULL;
    END IF;
$sql$;
    omit text := $sql$
            AND NOT EXISTS (SELECT 1 FROM managed_runtime.agents a WHERE a.agent_id=w.agent_user_id)$sql$;
BEGIN
    IF cardinality(string_to_array(first,clause||marker))<>2 OR cardinality(string_to_array(second,admitted||omit))<>2 THEN
        RAISE EXCEPTION 'Unexpected topic or delivery trigger definition';
    END IF;
    EXECUTE replace(first,clause||marker,marker);
    EXECUTE replace(second,admitted||omit,admitted);
END $managed$;

-- Only this release's triggers may be removed with their functions.
DO $dependencies$
BEGIN
  IF EXISTS (
    WITH expected(fn,rel,name) AS (VALUES
      ('managed_runtime.queue_wake()'::regprocedure,'chat.message_agent_wakes'::regclass,'managed_queue_wake'),
      ('managed_runtime.admit_wake()'::regprocedure,'chat.message_agent_wakes'::regclass,'managed_admit_wake'),
      ('managed_runtime.guard_group_seat()'::regprocedure,'chat.chat_members'::regclass,'managed_group_seat')
    )
    SELECT FROM pg_depend d
    LEFT JOIN pg_trigger t ON d.classid='pg_trigger'::regclass AND t.oid=d.objid
    WHERE d.refclassid='pg_proc'::regclass AND d.refobjid IN (SELECT fn FROM expected)
      AND NOT EXISTS (SELECT FROM expected e WHERE e.fn=d.refobjid AND e.rel=t.tgrelid AND e.name=t.tgname)
  ) THEN RAISE EXCEPTION 'Unexpected managed group trigger dependency'; END IF;
END $dependencies$;
DROP FUNCTION managed_runtime.queue_wake(),
    managed_runtime.admit_wake(),
    managed_runtime.guard_group_seat() CASCADE;
DROP FUNCTION managed_runtime.reply(text,text,text,text,uuid),
    managed_runtime.set_group_agent(text,text,text,boolean),
    managed_runtime.handover_group(text,text,text,boolean);
CREATE OR REPLACE FUNCTION managed_runtime.can_deliver(p_agent text,p_chat text,p_message text,p_actor uuid)
RETURNS boolean LANGUAGE sql STABLE SET search_path='' AS $$SELECT false$$;
REVOKE ALL ON FUNCTION managed_runtime.can_deliver(text,text,text,uuid) FROM PUBLIC,anon,authenticated,service_role;
DROP FUNCTION managed_runtime.can_invoke(text,text,text),managed_runtime.group_allows(uuid,text,text,text,text);
DROP TABLE managed_runtime.calls,managed_runtime.group_seats;
DELETE FROM gugu_install.releases WHERE version = '20261231160400_managed_groups';
COMMIT;
