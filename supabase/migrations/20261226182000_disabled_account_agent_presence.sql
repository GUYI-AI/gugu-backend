-- An agent of an account that cannot be used (banned, deleted, or refused by hooks.principal_live) has no computer that
-- reaches it, and both presence reads say so. Until now such an agent had no value to push: its computer going offline
-- reached no one, so a window already open kept showing it online, while a fresh read gave the computer's own row.
--
-- One new function and two changed ones; creating or replacing a function locks no table.
-- Rollback in ops/rollback-disabled-account-agent-presence.sql.
SET LOCAL lock_timeout = '5s';

-- @@@updated-at-stays - a client drops a value older than the one it holds, so only the reading changes here: the value
-- keeps the time and revision it would have had.
CREATE FUNCTION identity.agent_presence_reach(p_presence jsonb) RETURNS jsonb
    LANGUAGE sql STABLE SET search_path TO ''
AS $function$
    SELECT CASE WHEN p_presence ->> 'account_status' = 'active'
                 AND NOT identity.user_is_live(p_presence ->> 'agent_user_id')
        THEN p_presence || '{"device_status": "offline", "runtime_status": "offline", "activity_status": "idle",
                             "agent_status": null, "agent_status_detail": null}'::jsonb
        ELSE p_presence END
$function$;
REVOKE ALL ON FUNCTION identity.agent_presence_reach(jsonb) FROM PUBLIC, anon, authenticated, service_role;

-- The pushed value: every agent that is not removed has one.
DO $edit$
DECLARE def text := pg_get_functiondef('identity.build_agent_presence_payload(text)'::regprocedure);
    listed constant text := 'AND u.type = ''agent'' AND identity.user_is_live(u.id);';
    answered constant text := E'IF v_payload IS NOT NULL THEN\n        RETURN v_payload;';
BEGIN
    IF length(def) - length(replace(def, listed, '')) <> length(listed)
       OR length(def) - length(replace(def, answered, '')) <> length(answered) THEN
        RAISE EXCEPTION 'Unexpected build_agent_presence_payload definition';
    END IF;
    def := replace(def, listed, 'AND u.type = ''agent'' AND u.removed_at IS NULL;');
    EXECUTE replace(def, answered, E'IF v_payload IS NOT NULL THEN\n        RETURN jsonb_build_object(''presence'', identity.agent_presence_reach(v_payload -> ''presence''));');
END $edit$;

-- The read: the same value as the pushed one.
DO $edit$
DECLARE def text := pg_get_functiondef('identity.get_agent_presence_batch(text[])'::regprocedure);
    given constant text := '''presence'',p.payload->''presence'') END';
BEGIN
    IF length(def) - length(replace(def, given, '')) <> length(given) THEN
        RAISE EXCEPTION 'Unexpected get_agent_presence_batch definition';
    END IF;
    EXECUTE replace(def, given, '''presence'',identity.agent_presence_reach(p.payload->''presence'')) END');
END $edit$;
-- Replacing a function closes it to clients (gg_revoke_public_execute_on_functions); the grant is given back.
GRANT EXECUTE ON FUNCTION identity.get_agent_presence_batch(text[]) TO authenticated;
