-- Takes 20270102000000_agent_sets_managed_group_avatar back: only an actor's own group role changes a group's picture again. Pictures already set stay.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL search_path = pg_catalog;
SELECT pg_advisory_xact_lock(hashtextextended('gugu:foundation-install:v1', 0));
DO $order$
BEGIN
    IF (SELECT max(version) FROM gugu_install.releases WHERE version <> 'foundation-v1')
        IS DISTINCT FROM '20270102000000_agent_sets_managed_group_avatar' THEN
        RAISE EXCEPTION 'Rollback requires 20270102000000_agent_sets_managed_group_avatar as the latest release';
    END IF;
END $order$;

CREATE OR REPLACE FUNCTION pg_temp.avatar_patch(f regprocedure,old text,new text) RETURNS void LANGUAGE plpgsql AS $patch$
DECLARE def text := pg_get_functiondef(f);
  granted boolean := has_function_privilege('authenticated',f,'execute');
BEGIN
  IF (length(def)-length(replace(def,old,'')))/length(old)<>1 THEN RAISE EXCEPTION 'Unexpected % definition',f; END IF;
  EXECUTE replace(def,old,new);
  -- The installation revokes authenticated EXECUTE on every CREATE OR REPLACE.
  IF granted AND NOT has_function_privilege('authenticated',f,'execute') THEN
    EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO authenticated',f);
  END IF;
END $patch$;

SELECT pg_temp.avatar_patch('chat.update_group_as(text,jsonb,text)',
  'v_actor := chat_private.require_group_editor(p_chat_id, p_changes, p_as_user_id);',
  'v_actor := chat.require_group_manager(p_chat_id, p_as_user_id);');
DROP FUNCTION chat_private.require_group_editor(text,jsonb,text);

DELETE FROM gugu_install.releases WHERE version = '20270102000000_agent_sets_managed_group_avatar';
COMMIT;
