-- A client tells a limit refusal from any other error by its HINT, never by its sentence. The sentences are
-- unchanged, since installed clients still read them. The codes, which a deployment's own refusals use too:
--   file_transfer_too_large, file_transfer_account_storage_full, file_transfer_group_storage_full,
--   file_transfer_account_download_full (as before);
--   limit_agent_total, limit_groups_per_user, limit_friends, limit_peer_friends, limit_group_members,
--   limit_group_bots, limit_group_max_members, limit_devices, limit_tunnels.
-- Rollback: ops/rollback-limit-refusal-codes.sql.
SET LOCAL lock_timeout='5s';

CREATE OR REPLACE FUNCTION pg_temp.limit_patch(f regprocedure,old text,new text) RETURNS void LANGUAGE plpgsql AS $patch$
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

SELECT pg_temp.limit_patch('chat_private.check_resource(jsonb,text,bigint,bigint)',
  $$ELSE 'resource_limit' END$$, $$ELSE 'limit_'||k END$$);
SELECT pg_temp.limit_patch('chat_private.check_friend_growth()',
  $$HINT='resource_limit'$$, $$HINT='limit_peer_friends'$$);
SELECT pg_temp.limit_patch('chat_private.track_group_capacity()',
  $$HINT='resource_limit'$$, $$HINT='limit_group_max_members'$$);

-- Which cap of a group is full, and how that is said: the one place that decides either.
DROP FUNCTION chat_private.group_denial(text,text,boolean,text);
CREATE FUNCTION chat_private.group_denial(room text,joining text,restoring boolean DEFAULT false,
  legacy text DEFAULT 'member_limit_reached',OUT code text,OUT message text)
LANGUAGE plpgsql STABLE SET search_path='' AS $$
DECLARE g chat.chats; p jsonb; counts jsonb; k text; cap bigint; used bigint;
BEGIN
  SELECT * INTO g FROM chat.chats WHERE id=room AND kind='group';
  IF NOT FOUND OR g.status='archived' OR (NOT restoring AND chat.is_chat_member(room,joining)) THEN RETURN; END IF;
  p:=chat_private.group_policy(g);
  counts:=chat_private.group_counts(room,joining);
  FOREACH k IN ARRAY ARRAY['group_bots','group_members'] LOOP
    cap:=(p->'limits'->>k)::bigint;
    IF cap IS NULL OR (k='group_bots' AND NOT identity.is_bot(joining)) THEN CONTINUE; END IF;
    used:=(counts->>k)::bigint;
    IF used>=cap THEN
      code:='limit_'||k;
      message:=CASE WHEN k='group_members' AND NOT (p ? 'deployment') THEN legacy
        ELSE chat_private.resource_message(p,k,used,cap) END;
      RETURN;
    END IF;
  END LOOP;
END $$;
REVOKE ALL ON FUNCTION chat_private.group_denial(text,text,boolean,text) FROM PUBLIC,anon,authenticated,service_role;

SELECT pg_temp.limit_patch('chat_private.check_group_growth(text,text,boolean,text)',
  'DECLARE denial text;', 'DECLARE denial record;');
SELECT pg_temp.limit_patch('chat_private.check_group_growth(text,text,boolean,text)',
  'denial:=chat_private.group_denial(room,joining,restoring,legacy);',
  'SELECT * INTO denial FROM chat_private.group_denial(room,joining,restoring,legacy);');
SELECT pg_temp.limit_patch('chat_private.check_group_growth(text,text,boolean,text)',
  $$IF denial IS NOT NULL THEN RAISE EXCEPTION '%',denial USING ERRCODE='23514',HINT='resource_limit'; END IF;$$,
  $$IF denial.code IS NOT NULL THEN RAISE EXCEPTION '%',denial.message USING ERRCODE='23514',HINT=denial.code; END IF;$$);
SELECT pg_temp.limit_patch('chat.group_add_denial(text,text,text,boolean,boolean)',
  'RETURN chat_private.group_denial(p_chat_id,p_user_id);',
  'RETURN (chat_private.group_denial(p_chat_id,p_user_id)).message;');

-- group_add_denial answers with a value, so an entry that refuses on it raises it here: a full group keeps its
-- sentence and gets the code; anything else is said as the entry says it.
CREATE FUNCTION chat_private.refuse_group_add(room text,joining text,denial text,otherwise text DEFAULT NULL)
RETURNS void LANGUAGE plpgsql SET search_path='' AS $$
DECLARE full_group record;
BEGIN
  SELECT * INTO full_group FROM chat_private.group_denial(room,joining);
  IF full_group.message=denial THEN RAISE EXCEPTION '%',denial USING HINT=full_group.code; END IF;
  RAISE EXCEPTION '%',coalesce(otherwise,denial);
END $$;
REVOKE ALL ON FUNCTION chat_private.refuse_group_add(text,text,text,text) FROM PUBLIC,anon,authenticated,service_role;

SELECT pg_temp.limit_patch('chat.add_group_agent_v2(text,text,text,text,boolean,text,boolean)',
  $$THEN RAISE EXCEPTION '%', v_denial; END IF;$$,
  'THEN PERFORM chat_private.refuse_group_add(p_chat_id,p_agent_user_id,v_denial); END IF;');
SELECT pg_temp.limit_patch('chat.create_gugu_group(text,text,text,jsonb,text,text)',
  $$RAISE EXCEPTION 'cannot add % to group %: %', member_user_id, p_chat_id, member_denial;$$,
  $$PERFORM chat_private.refuse_group_add(p_chat_id,member_user_id,member_denial,
                format('cannot add %s to group %s: %s',member_user_id,p_chat_id,member_denial));$$);
SELECT pg_temp.limit_patch('chat.decide_group_join(text,boolean,text)',
  $$THEN RAISE EXCEPTION '%', v_denial; END IF;$$,
  'THEN PERFORM chat_private.refuse_group_add(v_req.chat_id,v_req.requester_user_id,v_denial); END IF;');
SELECT pg_temp.limit_patch('chat.request_group_invitation_as_v2(text,text,text,text,boolean)',
  $$THEN RAISE EXCEPTION '%',v_denial; END IF;$$,
  'THEN PERFORM chat_private.refuse_group_add(p_chat_id,v_target.id,v_denial); END IF;');
