-- Rollback of 20261226180800_disabled_account_agent_presence.sql: the pushed presence of a disabled account's agent is
-- empty again, and a read gives its computer's own row.
BEGIN;
SET LOCAL lock_timeout = '5s';
SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('gugu:foundation-install:v1', 0));
DO $order$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM gugu_install.releases WHERE version = '20261226180800_disabled_account_agent_presence')
       OR EXISTS (SELECT 1 FROM gugu_install.releases WHERE version <> 'foundation-v1' AND version > '20261226180800_disabled_account_agent_presence') THEN
        RAISE EXCEPTION '20261226180800_disabled_account_agent_presence rollback requires its release and no later release';
    END IF;
END $order$;

DO $edit$
DECLARE def text := pg_get_functiondef('identity.build_agent_presence_payload(text)'::regprocedure);
    listed constant text := 'AND u.type = ''agent'' AND u.removed_at IS NULL;';
    answered constant text := E'IF v_payload IS NOT NULL THEN\n        RETURN jsonb_build_object(''presence'', identity.agent_presence_reach(v_payload -> ''presence''));';
BEGIN
    IF length(def) - length(replace(def, listed, '')) <> length(listed)
       OR length(def) - length(replace(def, answered, '')) <> length(answered) THEN
        RAISE EXCEPTION 'Unexpected build_agent_presence_payload definition';
    END IF;
    def := replace(def, listed, 'AND u.type = ''agent'' AND identity.user_is_live(u.id);');
    EXECUTE replace(def, answered, E'IF v_payload IS NOT NULL THEN\n        RETURN v_payload;');
END $edit$;

DO $edit$
DECLARE def text := pg_get_functiondef('identity.get_agent_presence_batch(text[])'::regprocedure);
    added constant text := '''presence'',identity.agent_presence_reach(p.payload->''presence'')) END';
BEGIN
    IF length(def) - length(replace(def, added, '')) <> length(added) THEN
        RAISE EXCEPTION 'Unexpected get_agent_presence_batch definition';
    END IF;
    EXECUTE replace(def, added, '''presence'',p.payload->''presence'') END');
END $edit$;
GRANT EXECUTE ON FUNCTION identity.get_agent_presence_batch(text[]) TO authenticated;

DROP FUNCTION identity.agent_presence_reach(jsonb);
DELETE FROM gugu_install.releases WHERE version = '20261226180800_disabled_account_agent_presence';
NOTIFY pgrst, 'reload schema';
COMMIT;
