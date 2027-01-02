-- A group manager can have their own Agent draw the group's picture. An Agent seated in the group whose owner manages
-- it may change the three avatar fields, which travel together, and nothing else; every other setting still asks for the
-- actor's own group role.
-- Rollback: ops/rollback-agent-sets-managed-group-avatar.sql.
SET LOCAL lock_timeout='5s';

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

CREATE FUNCTION chat_private.require_group_editor(p_chat_id text, p_changes jsonb, p_as_user_id text) RETURNS text
    LANGUAGE plpgsql STABLE SECURITY DEFINER
    SET search_path TO ''
    AS $$
DECLARE v_actor TEXT := chat.require_group_actor(p_as_user_id);
BEGIN
    IF p_changes ?& ARRAY['avatar_url','avatar_storage_bucket_id','avatar_storage_object_name']
       AND p_changes - ARRAY['avatar_url','avatar_storage_bucket_id','avatar_storage_object_name'] = '{}'::jsonb
       AND EXISTS (
           SELECT 1 FROM chat.active_members m JOIN identity.users u ON u.id = m.user_id
           WHERE m.chat_id = p_chat_id AND m.user_id = v_actor AND u.type = 'agent'
             AND chat.group_is_manager(p_chat_id, u.owner_user_id)
       ) THEN
        RETURN v_actor;
    END IF;
    RETURN chat.require_group_manager(p_chat_id, v_actor);
END;
$$;
REVOKE ALL ON FUNCTION chat_private.require_group_editor(text,jsonb,text) FROM PUBLIC,anon,authenticated,service_role;

SELECT pg_temp.avatar_patch('chat.update_group_as(text,jsonb,text)',
  'v_actor := chat.require_group_manager(p_chat_id, p_as_user_id);',
  'v_actor := chat_private.require_group_editor(p_chat_id, p_changes, p_as_user_id);');
