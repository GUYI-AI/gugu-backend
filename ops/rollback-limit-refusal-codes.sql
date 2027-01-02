-- Takes 20270101005000_limit_refusal_codes back: limit refusals other than file transfers say 'resource_limit' again,
-- and entries into a full group raise the sentence with no code.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL search_path = pg_catalog;
SELECT pg_advisory_xact_lock(hashtextextended('gugu:foundation-install:v1', 0));
DO $order$
BEGIN
    IF (SELECT max(version) FROM gugu_install.releases WHERE version <> 'foundation-v1')
        IS DISTINCT FROM '20270101005000_limit_refusal_codes' THEN
        RAISE EXCEPTION 'Rollback requires 20270101005000_limit_refusal_codes as the latest release';
    END IF;
END $order$;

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

SELECT pg_temp.limit_patch('chat.add_group_agent_v2(text,text,text,text,boolean,text,boolean)',
  'THEN PERFORM chat_private.refuse_group_add(p_chat_id,p_agent_user_id,v_denial); END IF;',
  $$THEN RAISE EXCEPTION '%', v_denial; END IF;$$);
SELECT pg_temp.limit_patch('chat.create_gugu_group(text,text,text,jsonb,text,text)',
  $$PERFORM chat_private.refuse_group_add(p_chat_id,member_user_id,member_denial,
                format('cannot add %s to group %s: %s',member_user_id,p_chat_id,member_denial));$$,
  $$RAISE EXCEPTION 'cannot add % to group %: %', member_user_id, p_chat_id, member_denial;$$);
SELECT pg_temp.limit_patch('chat.decide_group_join(text,boolean,text)',
  'THEN PERFORM chat_private.refuse_group_add(v_req.chat_id,v_req.requester_user_id,v_denial); END IF;',
  $$THEN RAISE EXCEPTION '%', v_denial; END IF;$$);
SELECT pg_temp.limit_patch('chat.request_group_invitation_as_v2(text,text,text,text,boolean)',
  'THEN PERFORM chat_private.refuse_group_add(p_chat_id,v_target.id,v_denial); END IF;',
  $$THEN RAISE EXCEPTION '%',v_denial; END IF;$$);
DROP FUNCTION chat_private.refuse_group_add(text,text,text,text);

SELECT pg_temp.limit_patch('chat.group_add_denial(text,text,text,boolean,boolean)',
  'RETURN (chat_private.group_denial(p_chat_id,p_user_id)).message;',
  'RETURN chat_private.group_denial(p_chat_id,p_user_id);');
SELECT pg_temp.limit_patch('chat_private.check_group_growth(text,text,boolean,text)',
  $$IF denial.code IS NOT NULL THEN RAISE EXCEPTION '%',denial.message USING ERRCODE='23514',HINT=denial.code; END IF;$$,
  $$IF denial IS NOT NULL THEN RAISE EXCEPTION '%',denial USING ERRCODE='23514',HINT='resource_limit'; END IF;$$);
SELECT pg_temp.limit_patch('chat_private.check_group_growth(text,text,boolean,text)',
  'SELECT * INTO denial FROM chat_private.group_denial(room,joining,restoring,legacy);',
  'denial:=chat_private.group_denial(room,joining,restoring,legacy);');
SELECT pg_temp.limit_patch('chat_private.check_group_growth(text,text,boolean,text)',
  'DECLARE denial record;', 'DECLARE denial text;');

DROP FUNCTION chat_private.group_denial(text,text,boolean,text);
CREATE FUNCTION chat_private.group_denial(room text,joining text,restoring boolean DEFAULT false,
  legacy text DEFAULT 'member_limit_reached') RETURNS text
LANGUAGE plpgsql STABLE SET search_path='' AS $$
DECLARE g chat.chats; p jsonb; counts jsonb; k text; cap bigint; used bigint;
BEGIN
  SELECT * INTO g FROM chat.chats WHERE id=room AND kind='group';
  IF NOT FOUND OR g.status='archived' OR (NOT restoring AND chat.is_chat_member(room,joining)) THEN RETURN NULL; END IF;
  p:=chat_private.group_policy(g);
  counts:=chat_private.group_counts(room,joining);
  FOREACH k IN ARRAY ARRAY['group_bots','group_members'] LOOP
    cap:=(p->'limits'->>k)::bigint;
    IF cap IS NULL OR (k='group_bots' AND NOT identity.is_bot(joining)) THEN CONTINUE; END IF;
    used:=(counts->>k)::bigint;
    IF used>=cap THEN
      IF k='group_members' AND NOT (p ? 'deployment') THEN RETURN legacy; END IF;
      RETURN chat_private.resource_message(p,k,used,cap);
    END IF;
  END LOOP;
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION chat_private.group_denial(text,text,boolean,text) FROM PUBLIC,anon,authenticated,service_role;

SELECT pg_temp.limit_patch('chat_private.track_group_capacity()',
  $$HINT='limit_group_max_members'$$, $$HINT='resource_limit'$$);
SELECT pg_temp.limit_patch('chat_private.check_friend_growth()',
  $$HINT='limit_peer_friends'$$, $$HINT='resource_limit'$$);
SELECT pg_temp.limit_patch('chat_private.check_resource(jsonb,text,bigint,bigint)',
  $$ELSE 'limit_'||k END$$, $$ELSE 'resource_limit' END$$);

DELETE FROM gugu_install.releases WHERE version = '20270101005000_limit_refusal_codes';
COMMIT;
