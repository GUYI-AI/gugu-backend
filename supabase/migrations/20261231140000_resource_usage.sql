-- Resource accounting. Policy is optional, installed only by the operator.
-- The private policy and its list of principals are never returned to the client.
-- Rollback: ops/rollback-resource-usage.sql
SET LOCAL lock_timeout = '5s';
SET LOCAL search_path=pg_catalog;

-- Keep the exact pre-upgrade definitions and grants. Do not freeze a copy of
-- a deployment's extension code in the source tree.
CREATE TABLE chat_private.resource_predecessors AS
  SELECT p.oid::regprocedure::text AS signature,pg_get_functiondef(p.oid) AS definition,
         has_function_privilege('authenticated',p.oid,'execute') AS callable
    FROM pg_proc p WHERE p.oid IN (
      'chat.enforce_group_member_limit()'::regprocedure,
      'chat.group_add_denial(text,text,text,boolean,boolean)'::regprocedure,
      'chat.request_group_invitation_as_v2(text,text,text,text,boolean)'::regprocedure,
      'chat.decide_group_invitation_as(text,boolean,text)'::regprocedure,
      'chat.join_public_group(integer,text)'::regprocedure,
      'chat.request_group_join(integer,text,text)'::regprocedure,
      'chat.group_info_as(text,text)'::regprocedure,
      'identity.gugu_machine_limit_refusal(uuid,text,text)'::regprocedure,
      'chat.file_managed_upload_prepare(text,text,bigint,text)'::regprocedure,
      'chat.file_upload_request(jsonb,text)'::regprocedure,
      'chat.file_transfer_reserve(uuid,text,text,text,bigint,text)'::regprocedure,
      'chat.file_transfer_reference_guard()'::regprocedure)
  UNION ALL SELECT 'max_members',pg_get_expr(adbin,adrelid),false FROM pg_attrdef d JOIN pg_attribute a
    ON a.attrelid=d.adrelid AND a.attnum=d.adnum WHERE d.adrelid='chat.chats'::regclass AND a.attname='max_members';
ALTER TABLE chat_private.resource_predecessors ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON chat_private.resource_predecessors FROM PUBLIC,anon,authenticated,service_role;

CREATE FUNCTION hooks.additional_storage(p_pool text) RETURNS bigint
LANGUAGE sql STABLE SET search_path=pg_catalog AS $hook$SELECT NULL::bigint$hook$;
REVOKE ALL ON FUNCTION hooks.additional_storage(text) FROM PUBLIC,anon,authenticated,service_role;

CREATE FUNCTION hooks.resource_policy(p_account text) RETURNS jsonb
LANGUAGE sql STABLE SET search_path=pg_catalog AS $$ SELECT '{}'::jsonb $$;
REVOKE ALL ON FUNCTION hooks.resource_policy(text) FROM PUBLIC,anon,authenticated,service_role;

CREATE FUNCTION chat_private.resources(p_account text) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path='' AS $$
DECLARE policy jsonb := hooks.resource_policy(p_account);
BEGIN
  IF p_account IS NULL OR policy IS NULL OR jsonb_typeof(policy)<>'object' THEN
    RAISE EXCEPTION '暂时无法读取用量，请稍后重试。' USING ERRCODE='55000';
  END IF;
  RETURN jsonb_build_object('pool',p_account,'accounts',jsonb_build_array(p_account),
                            'limits','{}'::jsonb,'actions','{}'::jsonb) || policy;
END $$;

CREATE FUNCTION chat_private.resource_lock(p_policy jsonb, p_key text) RETURNS void
LANGUAGE sql SET search_path='' AS $$
  SELECT pg_advisory_xact_lock(hashtextextended('resource:' || p_key || ':' || (p_policy->>'pool'),0))
$$;

CREATE FUNCTION chat_private.resource_label(k text) RETURNS text
LANGUAGE sql IMMUTABLE SET search_path='' AS $$
  SELECT CASE k WHEN 'agent_total' THEN '数字员工' WHEN 'groups_per_user' THEN '自己建的群'
    WHEN 'friends' THEN '好友' WHEN 'group_members' THEN '群成员' WHEN 'group_agents' THEN '群内数字员工'
    WHEN 'group_bots' THEN '群机器人' WHEN 'devices' THEN '接入设备' WHEN 'tunnels' THEN '远程隧道接入'
    WHEN 'storage_bytes' THEN '文件存储' WHEN 'download_bytes' THEN '本月下载' WHEN 'file_bytes' THEN '单个文件' END
$$;
CREATE FUNCTION chat_private.resource_amount(n bigint,k text) RETURNS text
LANGUAGE sql IMMUTABLE SET search_path='' AS $$
  SELECT CASE WHEN right(k,6)<>'_bytes' THEN n::text
    WHEN n>=1073741824 AND n%1073741824=0 THEN (n/1073741824)::text||' GB'
    WHEN n>=1048576 AND n%1048576=0 THEN (n/1048576)::text||' MB'
    ELSE n::text||' B' END
$$;
CREATE FUNCTION chat_private.resource_message(p jsonb,k text,used bigint,cap bigint,warning boolean DEFAULT false)
RETURNS text LANGUAGE sql STABLE SET search_path='' AS $$
  SELECT CASE
    WHEN k='group_members' AND used>cap THEN
      '群里有 '||used||' 人，上限 '||cap||' 人。已在群里的不受影响，暂时不能再加。'
    WHEN k='friends' AND used>cap THEN
      '好友 '||used||' 个，上限 '||cap||' 个。已有的照常联系。先删除不常联系的再添加。'
    WHEN k='devices' AND used>cap THEN
      CASE WHEN p->>'shared'='true' THEN '团队' ELSE '' END||
      '接入设备 '||used||' 台，上限 '||cap||' 台。已接的照常用，暂时不能再加。'||
      coalesce(p->'actions'->>k,'移除不用的设备。')
    WHEN k='group_members' AND NOT warning THEN '群已满（'||used||'/'||cap||'）。'||
      CASE WHEN NOT coalesce((p->>'can_manage')::boolean,false) THEN '请联系群管理员。'
        WHEN coalesce((p->>'lower_max')::boolean,false) THEN '移除成员，或调高成员上限。'
        ELSE '移除成员后再添加。' END
    WHEN k='download_bytes' AND NOT warning AND NOT coalesce((p->'observe') ? k,false) AND used>=cap THEN
      '本月下载已用完（'||chat_private.resource_amount(used,k)||'/'||chat_private.resource_amount(cap,k)||'），'||
      to_char(date_trunc('month',now() AT TIME ZONE 'UTC')+interval '1 month','YYYY-MM-DD"T"HH24:MI:SS"Z"')||' 恢复。'
    WHEN k='file_bytes' THEN
      '文件 '||chat_private.resource_amount(used,k)||'，单个文件最大 '||chat_private.resource_amount(cap,k)||'。请压缩或拆分后上传。'
    WHEN k='storage_bytes' AND used>=cap AND p->>'shared' IS DISTINCT FROM 'true' THEN
      '你的文件存储已满（'||chat_private.resource_amount(used,k)||'/'||chat_private.resource_amount(cap,k)
        ||'），暂时传不了新文件。请清理不用的文件再上传。'
    ELSE CASE WHEN p->>'shared'='true' AND k IN ('agent_total','storage_bytes','download_bytes','devices','tunnels')
         THEN '团队' ELSE '' END || chat_private.resource_label(k)
    || CASE
      WHEN k='agent_total' AND used>cap THEN ' '||used||' 个，上限 '||cap||' 个。已有的照常用，暂时不能新建。'
      WHEN used<=cap AND (used=cap OR warning) THEN
        CASE WHEN warning THEN '快到上限了（' ELSE '已到上限（' END
        ||chat_private.resource_amount(used,k)||'/'||chat_private.resource_amount(cap,k)||'）。'
      ELSE '已用 '
        ||chat_private.resource_amount(used,k)||'，上限 '||chat_private.resource_amount(cap,k)||'。'
      END
    || CASE WHEN k='agent_total' AND used>cap THEN '' ELSE coalesce(p->'actions'->>k,CASE k
      WHEN 'agent_total' THEN '归档不用的就能再建。' WHEN 'groups_per_user' THEN '请解散不用的群。'
      WHEN 'friends' THEN '先删除不常联系的再添加。' WHEN 'group_members' THEN '请联系群管理员调整人数或腾出名额。'
      WHEN 'group_agents' THEN '请移出不用的数字员工。' WHEN 'group_bots' THEN '请移出不用的机器人。'
      WHEN 'devices' THEN '请移除不用的设备。' WHEN 'tunnels' THEN '请改用 SSH 或移除不用的隧道。'
      WHEN 'storage_bytes' THEN '请清理不用的文件再上传。'
      WHEN 'download_bytes' THEN CASE WHEN warning THEN '请留意剩余下载量。'
        ELSE '下次重置时间为 '||to_char(date_trunc('month',now() AT TIME ZONE 'UTC')+interval '1 month','YYYY-MM-DD"T"HH24:MI:SS"Z"')||'。' END END) END
  END
$$;
CREATE FUNCTION chat_private.check_resource(p jsonb,k text,used bigint,delta bigint DEFAULT 1)
RETURNS void LANGUAGE plpgsql SET search_path='' AS $$
DECLARE cap bigint := (p->'limits'->>k)::bigint;
BEGIN
  IF delta>0 AND used+delta>cap AND NOT coalesce((p->'observe') ? k,false) THEN
    RAISE EXCEPTION USING MESSAGE=chat_private.resource_message(p,k,used,cap),
      HINT=CASE k WHEN 'storage_bytes' THEN 'file_transfer_account_storage_full'
                  WHEN 'download_bytes' THEN 'file_transfer_account_download_full'
                  WHEN 'file_bytes' THEN 'file_transfer_too_large' ELSE 'resource_limit' END,
      DETAIL=cap::text;
  END IF;
END $$;

-- A transfer of ownership changes neither the original account's count nor the group's policy.
-- No retained creation event in the base schema. Keep ambiguous imports unassigned for reconciliation.
CREATE TABLE chat_private.group_origins (
  chat_id text PRIMARY KEY REFERENCES chat.chats(id) ON DELETE CASCADE,
  account_id text,
  custom_max boolean NOT NULL
);
ALTER TABLE chat_private.group_origins ENABLE ROW LEVEL SECURITY;
CREATE INDEX group_origins_by_creator ON chat_private.group_origins(account_id);
-- Lock before taking the snapshot so a concurrent creation cannot miss both
-- the snapshot and the trigger. Never attribute an import to its present owner.
ALTER TABLE chat.chats ALTER COLUMN max_members SET DEFAULT 2147483647;
INSERT INTO chat_private.group_origins SELECT id,NULL,true FROM chat.chats WHERE kind='group';

CREATE FUNCTION chat_private.account_count(k text,a text,p jsonb) RETURNS bigint
LANGUAGE sql STABLE SET search_path='' AS $$
  SELECT CASE k
    WHEN 'agent_total' THEN (SELECT count(*) FROM identity.users u
      WHERE u.type='agent' AND u.removed_at IS NULL AND u.session_archived_at IS NULL
        AND u.owner_user_id IN (SELECT jsonb_array_elements_text(p->'accounts')))
    WHEN 'groups_per_user' THEN (SELECT count(*) FROM chat_private.group_origins g JOIN chat.chats c ON c.id=g.chat_id
      WHERE g.account_id=a AND c.status<>'archived')
    WHEN 'friends' THEN (SELECT count(*) FROM identity.active_friendships f
       JOIN identity.users x ON x.id=f.user_a_id JOIN identity.users y ON y.id=f.user_b_id
       WHERE a IN (f.user_a_id,f.user_b_id) AND x.type='human' AND y.type='human') END
$$;

CREATE FUNCTION chat_private.check_agent_growth() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE p jsonb;
BEGIN
  IF NEW.type<>'agent' OR NEW.session_archived_at IS NOT NULL OR NEW.removed_at IS NOT NULL
     OR NEW.owner_user_id IS NULL THEN RETURN NEW; END IF;
  IF TG_OP='UPDATE' AND OLD.session_archived_at IS NULL AND OLD.removed_at IS NULL
    AND NEW.owner_user_id=OLD.owner_user_id THEN RETURN NEW; END IF;
  p:=chat_private.resources(NEW.owner_user_id);
  IF p->'limits'->>'agent_total' IS NULL THEN RETURN NEW; END IF;
  IF TG_OP='UPDATE' AND OLD.session_archived_at IS NULL AND OLD.removed_at IS NULL
    AND (p->'accounts') ? OLD.owner_user_id THEN RETURN NEW; END IF;
  PERFORM chat_private.resource_lock(p,'agent_total');
  PERFORM chat_private.check_resource(p,'agent_total',chat_private.account_count('agent_total',NEW.owner_user_id,p)-1);
  RETURN NEW;
END $$;
-- AFTER counts only rows actually admitted, not ON CONFLICT retries.
CREATE TRIGGER users_resource_growth AFTER INSERT OR UPDATE OF session_archived_at,owner_user_id,removed_at
ON identity.users FOR EACH ROW EXECUTE FUNCTION chat_private.check_agent_growth();

CREATE FUNCTION chat_private.check_friend_growth() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE a text; b text; who text; p jsonb;
BEGIN
  IF TG_TABLE_NAME='friend_requests' THEN
    IF NEW.status<>'pending' THEN RETURN NEW; END IF;
    a:=least(NEW.sender_id,NEW.receiver_id); b:=greatest(NEW.sender_id,NEW.receiver_id);
  ELSE
    a:=NEW.user_a_id; b:=NEW.user_b_id;
  END IF;
  IF (SELECT count(*) FROM identity.users WHERE id IN (a,b) AND type='human')<>2 THEN RETURN NEW; END IF;
  FOREACH who IN ARRAY ARRAY[a,b] LOOP
    PERFORM pg_advisory_xact_lock(hashtextextended('resource:friends:'||who,0));
  END LOOP;
  IF EXISTS(SELECT FROM identity.friendships WHERE user_a_id=a AND user_b_id=b) THEN RETURN NEW; END IF;
  FOREACH who IN ARRAY ARRAY[a,b] LOOP
    p:=chat_private.resources(who);
    IF p->'limits'->>'friends' IS NOT NULL THEN
      PERFORM chat_private.check_resource(p,'friends',chat_private.account_count('friends',who,p));
    END IF;
  END LOOP;
  RETURN NEW;
END $$;
CREATE TRIGGER friend_request_capacity BEFORE INSERT OR UPDATE OF status ON identity.friend_requests
FOR EACH ROW EXECUTE FUNCTION chat_private.check_friend_growth();
CREATE TRIGGER friendship_capacity BEFORE INSERT ON identity.friendships
FOR EACH ROW EXECUTE FUNCTION chat_private.check_friend_growth();

CREATE FUNCTION chat_private.group_policy(g chat.chats) RETURNS jsonb
LANGUAGE plpgsql STABLE SET search_path='' AS $$
DECLARE origin chat_private.group_origins; p jsonb; cap integer;
BEGIN
  IF g.kind='topic' THEN
    SELECT c.* INTO g FROM chat.chats c WHERE c.id=g.source_chat_id;
  END IF;
  SELECT * INTO origin FROM chat_private.group_origins WHERE chat_id=g.id;
  IF coalesce(origin.account_id,g.creator_user_id) IS NULL THEN
    RETURN jsonb_build_object('limits',jsonb_build_object('group_members',g.max_members));
  END IF;
  p:=chat_private.resources(coalesce(origin.account_id,g.creator_user_id));
  cap:=(p->'limits'->>'group_members')::integer;
  p:=p||jsonb_build_object('plan_group_members',cap,'can_manage',EXISTS(
    SELECT FROM chat.active_members m WHERE m.chat_id=g.id AND m.user_id=auth.uid()::text AND m.role IN ('admin','owner')),
    'lower_max',origin.custom_max IS TRUE AND (cap IS NULL OR g.max_members<cap));
  IF origin.custom_max IS TRUE THEN cap:=least(cap,g.max_members); END IF;
  RETURN jsonb_set(p,'{limits,group_members}',coalesce(to_jsonb(cap),'null'::jsonb));
END $$;

CREATE FUNCTION chat_private.track_group_capacity() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE a text; p jsonb; cap integer; custom boolean;
BEGIN
  IF NEW.kind<>'group' OR (TG_OP='UPDATE' AND NEW.status='archived') THEN RETURN NEW; END IF;
  IF TG_OP='INSERT' THEN
    SELECT coalesce(u.owner_user_id,u.id) INTO a FROM identity.users u WHERE u.id=NEW.creator_user_id;
    custom:=NEW.max_members<>2147483647;
    INSERT INTO chat_private.group_origins VALUES (NEW.id,a,custom);
  ELSE
    SELECT account_id,custom_max INTO a,custom FROM chat_private.group_origins WHERE chat_id=NEW.id;
    IF NEW.max_members IS DISTINCT FROM OLD.max_members THEN
      custom:=true;
      UPDATE chat_private.group_origins SET custom_max=true WHERE chat_id=NEW.id;
    END IF;
  END IF;
  IF coalesce(a,NEW.creator_user_id) IS NULL THEN RETURN NEW; END IF;
  p:=chat_private.resources(coalesce(a,NEW.creator_user_id));
  IF a IS NOT NULL AND NEW.status<>'archived' AND (TG_OP='INSERT' OR OLD.status='archived')
     AND p->'limits'->>'groups_per_user' IS NOT NULL THEN
    PERFORM pg_advisory_xact_lock(hashtextextended('resource:groups:'||a,0));
    PERFORM chat_private.check_resource(p,'groups_per_user',chat_private.account_count('groups_per_user',a,p)-1);
  END IF;
  cap:=(p->'limits'->>'group_members')::integer;
  IF custom AND NEW.max_members>cap AND (TG_OP='INSERT' OR NEW.max_members IS DISTINCT FROM OLD.max_members) THEN
    RAISE EXCEPTION '群人数设置为 %，上限 %。请调低人数。',NEW.max_members,cap USING HINT='resource_limit';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER chats_resource_origin AFTER INSERT OR UPDATE OF max_members,status ON chat.chats
FOR EACH ROW EXECUTE FUNCTION chat_private.track_group_capacity();

-- Only a trusted handover can reserve an occupied human seat. No session setting
-- can manufacture a credit. A rollback or commit discards any unclaimed seat.
CREATE TABLE chat_private.replacement_seats (
  tx xid8, room text, leaving text, joining text, PRIMARY KEY(tx,room,leaving), UNIQUE(tx,room,joining)
);
ALTER TABLE chat_private.replacement_seats ENABLE ROW LEVEL SECURITY;
CREATE FUNCTION chat_private.clean_replacement() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
BEGIN
  DELETE FROM chat_private.replacement_seats WHERE tx=NEW.tx AND room=NEW.room AND leaving=NEW.leaving;
  RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER replacement_done AFTER INSERT ON chat_private.replacement_seats
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION chat_private.clean_replacement();

CREATE FUNCTION chat_private.reserve_group_replacement(p_chat text,p_from text,p_to text) RETURNS void
LANGUAGE plpgsql SET search_path='' AS $$
BEGIN
  PERFORM chat.lock_lines(ARRAY[p_chat]);
  PERFORM 1 FROM chat.chats WHERE id=p_chat AND kind='group' FOR NO KEY UPDATE;
  IF NOT FOUND OR NOT chat.is_chat_member(p_chat,p_from) OR chat.is_chat_member(p_chat,p_to)
    OR (SELECT count(*) FROM identity.users WHERE type='human' AND id IN (p_from,p_to))<>2
  THEN RAISE EXCEPTION 'Invalid group replacement'; END IF;
  INSERT INTO chat_private.replacement_seats VALUES(pg_current_xact_id(),p_chat,p_from,p_to);
END $$;

CREATE FUNCTION chat_private.group_counts(room text,excluding text DEFAULT NULL) RETURNS jsonb
LANGUAGE sql STABLE SET search_path='' AS $$
  SELECT jsonb_build_object('group_members',count(*),'group_agents',count(*) FILTER(WHERE u.type='agent'),
    'group_bots',count(*) FILTER(WHERE u.type='agent' AND identity.is_bot(m.user_id)))
  FROM chat.active_members m JOIN identity.users u ON u.id=m.user_id
  WHERE m.chat_id=room AND m.user_id IS DISTINCT FROM excluding AND u.session_archived_at IS NULL
$$;

CREATE FUNCTION chat_private.group_denial(room text,joining text,restoring boolean DEFAULT false,
  legacy text DEFAULT 'member_limit_reached') RETURNS text
LANGUAGE plpgsql STABLE SET search_path='' AS $$
DECLARE g chat.chats; p jsonb; counts jsonb; agent boolean; k text; cap bigint; used bigint;
BEGIN
  SELECT * INTO g FROM chat.chats WHERE id=room AND kind='group';
  IF NOT FOUND OR g.status='archived' OR (NOT restoring AND chat.is_chat_member(room,joining)) THEN RETURN NULL; END IF;
  p:=chat_private.group_policy(g);
  SELECT type='agent' INTO agent FROM identity.users WHERE id=joining;
  counts:=chat_private.group_counts(room,joining);
  FOREACH k IN ARRAY ARRAY['group_bots','group_agents','group_members'] LOOP
    cap:=(p->'limits'->>k)::bigint;
    IF cap IS NULL OR (k='group_bots' AND NOT identity.is_bot(joining))
      OR (k='group_agents' AND NOT agent) THEN CONTINUE; END IF;
    used:=(counts->>k)::bigint;
    IF used>=cap THEN
      IF k='group_members' AND NOT (p ? 'deployment') THEN RETURN legacy; END IF;
      RETURN chat_private.resource_message(p,k,used,cap);
    END IF;
  END LOOP;
  RETURN NULL;
END $$;

CREATE FUNCTION chat_private.check_group_growth(room text,joining text,restoring boolean DEFAULT false,
  legacy text DEFAULT 'member_limit_reached') RETURNS void
LANGUAGE plpgsql SET search_path='' AS $$
DECLARE denial text;
BEGIN
  IF NOT EXISTS(SELECT FROM chat.chats WHERE id=room AND kind='group') THEN RETURN; END IF;
  PERFORM chat.lock_lines(ARRAY[room]);
  PERFORM 1 FROM chat.chats WHERE id=room FOR NO KEY UPDATE;
  IF restoring AND NOT EXISTS (
    SELECT FROM chat.chats c LEFT JOIN chat_private.group_origins o ON o.chat_id=c.id WHERE c.id=$1
      AND (chat_private.resources(coalesce(o.account_id,c.creator_user_id))->'limits')
        ?| ARRAY['group_members','group_agents','group_bots']
  ) THEN RETURN; END IF;
  IF NOT restoring THEN
    DELETE FROM chat_private.replacement_seats r WHERE r.tx=pg_current_xact_id_if_assigned()
      AND r.room=$1 AND r.joining=$2 AND NOT chat.is_chat_member(r.room,r.leaving);
    IF FOUND THEN RETURN; END IF;
  END IF;
  denial:=chat_private.group_denial(room,joining,restoring,legacy);
  IF denial IS NOT NULL THEN RAISE EXCEPTION '%',denial USING ERRCODE='23514',HINT='resource_limit'; END IF;
END $$;
CREATE OR REPLACE FUNCTION chat.enforce_group_member_limit() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
BEGIN
  PERFORM chat_private.check_group_growth(NEW.chat_id,NEW.user_id);
  RETURN NEW;
END $$;
CREATE FUNCTION chat_private.check_restored_memberships() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE room text;
BEGIN
  FOR room IN SELECT m.chat_id FROM chat.chat_members m JOIN chat.chats c ON c.id=m.chat_id WHERE m.user_id=NEW.user_id AND c.kind='group' AND c.status<>'archived' ORDER BY 1 LOOP
    PERFORM chat_private.check_group_growth(room,NEW.user_id,true);
  END LOOP;
  RETURN NEW;
END $$;
CREATE TRIGGER restored_membership_capacity AFTER UPDATE ON identity.member_liveness
FOR EACH ROW WHEN (NEW.is_live AND NEW.in_groups AND NOT (OLD.is_live AND OLD.in_groups))
EXECUTE FUNCTION chat_private.check_restored_memberships();

CREATE FUNCTION chat_private.invitation_capacity() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
BEGIN
  IF EXISTS (SELECT FROM chat.chats c LEFT JOIN chat_private.group_origins o ON o.chat_id=c.id
    WHERE c.id=NEW.chat_id AND (chat_private.resources(coalesce(o.account_id,c.creator_user_id))->'limits')
      ?| ARRAY['group_members','group_agents','group_bots']) THEN
    PERFORM chat_private.check_group_growth(NEW.chat_id,NEW.invitee_user_id);
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER invitation_capacity BEFORE INSERT ON chat.group_invitations
FOR EACH ROW EXECUTE FUNCTION chat_private.invitation_capacity();

-- Keep the current authorization, idempotency and lock order of each RPC.
-- Abort an upgrade if any of the targeted checks has changed.
CREATE FUNCTION pg_temp.resource_patch(f regprocedure,needle text,replacement text) RETURNS void
LANGUAGE plpgsql SET search_path='' AS $$
DECLARE body text:=pg_get_functiondef(f);
  was_granted boolean:=has_function_privilege('authenticated',f,'execute');
BEGIN
  IF array_length(string_to_array(body,needle),1)<>2 THEN RAISE EXCEPTION 'Check changed in %',f; END IF;
  EXECUTE replace(body,needle,replacement);
  -- The installation revokes authenticated EXECUTE on every CREATE OR REPLACE.
  IF was_granted THEN EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO authenticated',f); END IF;
END $$;
DO $upgrade$
DECLARE f regprocedure:='chat.group_add_denial(text,text,text,boolean,boolean)'::regprocedure;
  old_check text;
BEGIN
  old_check:=substring(pg_get_functiondef(f) FROM $re$IF \(SELECT count\(\*\) FROM chat.active_members m WHERE m.chat_id = p_chat_id AND identity.is_bot\(m.user_id\)\) >= [0-9]+ THEN\s+RETURN 'bot_limit_reached';\s+END IF;$re$);
  IF old_check IS NULL THEN RAISE EXCEPTION 'Bot check changed'; END IF;
  PERFORM pg_temp.resource_patch(f,old_check,'');
  PERFORM pg_temp.resource_patch(f,$old$SELECT count(*) INTO v_count FROM chat.active_members m JOIN identity.users u ON u.id = m.user_id WHERE m.chat_id = p_chat_id AND u.session_archived_at IS NULL;
        IF v_count >= v_chat.max_members THEN RETURN 'member_limit_reached'; END IF;$old$,
    'RETURN chat_private.group_denial(p_chat_id,p_user_id);');
  -- Pending invitations also check capacity. Lock the line before
  -- require_group_inviter takes the chat row, just as direct joins do.
  PERFORM pg_temp.resource_patch('chat.request_group_invitation_as_v2(text,text,text,text,boolean)',
    'v_group := chat.require_group_inviter(p_chat_id,v_actor);',
    'PERFORM chat.lock_lines(ARRAY[p_chat_id]);
    v_group := chat.require_group_inviter(p_chat_id,v_actor);');
  PERFORM pg_temp.resource_patch('chat.decide_group_invitation_as(text,boolean,text)',
    $old$IF v_count+(CASE WHEN chat.is_chat_member(v_group.id,v_actor) THEN 0 ELSE 1 END)>v_group.max_members THEN
        RAISE EXCEPTION 'member_limit_reached'; END IF;$old$,'PERFORM chat_private.check_group_growth(v_group.id,v_actor);');
  PERFORM pg_temp.resource_patch('chat.join_public_group(integer,text)',
    $old$if v_count >= v_max_members then
            raise exception 'Group member limit reached';
        end if;$old$,
    $new$perform chat_private.check_group_growth(v_chat_id,v_current_user_id,false,'Group member limit reached');$new$);
  PERFORM pg_temp.resource_patch('chat.request_group_join(integer,text,text)',
    $old$if v_count >= v_max then raise exception 'Group member limit reached'; end if;$old$,
    $new$perform chat_private.check_group_growth(v_chat_id,v_uid,false,'Group member limit reached');$new$);
  PERFORM pg_temp.resource_patch('chat.group_info_as(text,text)',
    $old$'max_members', v_group.max_members,$old$,
    $new$'max_members', coalesce((chat_private.group_policy(v_group)->'limits'->>'group_members')::integer,v_group.max_members),$new$);
END $upgrade$;

-- One row per physical server. An inactive tunnel releases only its tunnel slot.
-- A peer's private machine labels, identifiers and endpoint lists stay private.
CREATE FUNCTION chat_private.resource_machines(p jsonb,viewer uuid)
RETURNS TABLE(machine text,tunnel boolean,detail jsonb)
LANGUAGE sql STABLE SET search_path='' AS $$
  WITH endpoints AS (
    SELECT coalesce(nullif(d.machine_id,''),d.device_id) AS k,d.label,d.device_id,d.status,d.user_id,d.last_seen_at,
      d.capabilities->>'host_kind'='server' AS server,coalesce(e.via,'tunnel') AS route
    FROM identity.gugu_devices d LEFT JOIN identity.gugu_server_enrollments e
      ON e.user_id=d.user_id AND e.machine_id=d.machine_id
    WHERE d.user_id IN (SELECT jsonb_array_elements_text(p->'accounts')::uuid)
      AND NOT coalesce((p->'excluded_machines') ? (d.user_id::text||':'||d.machine_id),false)
  ), per_account AS (
    SELECT k,user_id, bool_or(server) AS server,
      bool_or(route='tunnel') AND NOT coalesce(NOT bool_or(status='online')
        AND max(last_seen_at) FILTER(WHERE isfinite(last_seen_at)) < now()-interval '7 days',false) AS tunnel,
      jsonb_build_object('machine_id',k,'label',(array_agg(label ORDER BY (status='online') DESC,last_seen_at DESC,device_id))[1],
        'device_ids',array_agg(device_id ORDER BY device_id)) AS info
    FROM endpoints GROUP BY k,user_id
  )
  SELECT k,bool_or(tunnel),(array_agg(info) FILTER(WHERE user_id=viewer))[1]
    FROM per_account WHERE server GROUP BY k
$$;
CREATE OR REPLACE FUNCTION identity.gugu_machine_limit_refusal(p_user_id uuid,p_machine_id text,p_via text DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path='' AS $$
DECLARE p jsonb; via text; k text; active boolean; connected boolean; used bigint; cap bigint;
  total bigint; tunnels bigint; details jsonb; remote_details jsonb; plan text;
BEGIN
  IF auth.uid() IS NOT NULL AND auth.uid() IS DISTINCT FROM p_user_id THEN
    RAISE EXCEPTION 'gugu_machine_limit_refusal: can only check the caller''s own machines';
  END IF;
  IF p_user_id IS NULL OR nullif(p_machine_id,'') IS NULL THEN RETURN NULL; END IF;
  p:=chat_private.resources(p_user_id::text);
  IF (p->'excluded_machines') ? (p_user_id::text||':'||p_machine_id) THEN RETURN NULL; END IF;
  IF NOT p ? 'deployment' THEN
    SELECT jsonb_set(p,'{limits}',p->'limits'||jsonb_build_object('devices',m.max_machines,
      'tunnels',m.max_tunnel_machines)),m.plan_id INTO p,plan FROM identity.machine_limits_for(p_user_id) m;
  ELSE plan:=p->>'plan'; END IF;
  IF p->'limits'->>'devices' IS NULL AND p->'limits'->>'tunnels' IS NULL THEN RETURN NULL; END IF;
  PERFORM chat_private.resource_lock(p,'devices');
  via:=coalesce(p_via,(SELECT e.via FROM identity.gugu_server_enrollments e
      WHERE e.user_id=p_user_id AND e.machine_id=p_machine_id),'tunnel');
  SELECT bool_or(m.machine=p_machine_id),bool_or(m.machine=p_machine_id AND m.tunnel),
    count(*),count(*) FILTER(WHERE m.tunnel),
    jsonb_agg(m.detail ORDER BY m.machine) FILTER(WHERE m.detail IS NOT NULL AND m.machine<>p_machine_id),
    jsonb_agg(m.detail ORDER BY m.machine) FILTER(WHERE m.detail IS NOT NULL AND m.tunnel AND m.machine<>p_machine_id)
  INTO connected,active,total,tunnels,details,remote_details
  FROM chat_private.resource_machines(p,p_user_id) m;
  IF NOT coalesce(connected,false) AND total>=(p->'limits'->>'devices')::bigint THEN
    k:='devices'; used:=total;
  ELSIF via='tunnel' AND NOT coalesce(active,false) AND tunnels>=(p->'limits'->>'tunnels')::bigint THEN
    k:='tunnels'; used:=tunnels; details:=remote_details;
  ELSE RETURN NULL; END IF;
  cap:=(p->'limits'->>k)::bigint;
  RETURN jsonb_build_object('limit',CASE k WHEN 'devices' THEN 'total' ELSE 'tunnel' END,'used',used,
    'max',cap,'plan',plan,'machine_id',p_machine_id,'via',via,'machines',coalesce(details,'[]'::jsonb),
    'message',chat_private.resource_message(p,k,used,cap));
END $$;

GRANT EXECUTE ON FUNCTION identity.gugu_machine_limit_refusal(uuid,text,text) TO authenticated;

-- Measure reservations separately from settled traffic. The existing immutable
-- provider events are the overage ledger, with the observation's UTC month.
CREATE FUNCTION chat_private.file_meter(p jsonb,k text)
RETURNS TABLE(used bigint,held bigint) LANGUAGE plpgsql STABLE SET search_path='' AS $$
DECLARE accounts text[]:=ARRAY(SELECT jsonb_array_elements_text(p->'accounts'));
  first_day timestamptz:=date_trunc('month',now(),'UTC');
BEGIN
  IF k='storage_bytes' THEN
    SELECT coalesce(sum(s.size_bytes),0) INTO used FROM chat.file_transfer_storage s
      WHERE s.owner_account=ANY(accounts) AND s.state<>'gone';
    -- Optional storage outside the transfer ledger. Read after the pool lock,
    -- never during policy lookup, and never for a per-member or room subtotal.
    IF p->>'shared'='true' AND p->>'pool' IS NOT NULL THEN
      used:=used+coalesce(hooks.additional_storage(p->>'pool'),0);
    END IF;
    SELECT coalesce(sum(greatest(0,r.bytes-r.actual_bytes)),0) INTO held
      FROM chat.file_transfer_reservations r WHERE r.kind='upload' AND r.account_id=ANY(accounts)
        AND r.state IN ('reserved','issued') AND (r.release_at IS NULL OR r.release_at>now());
  ELSIF k='download_bytes' THEN
    SELECT coalesce(sum(e.bytes),0) INTO used FROM chat.file_transfer_observations e
      JOIN chat.file_transfer_reservations r ON r.id=e.reservation_id
      WHERE r.kind='download' AND r.account_id=ANY(accounts) AND r.state<>'cancelled'
        AND e.observed_at>=first_day AND e.observed_at<first_day+interval '1 month';
    SELECT coalesce(sum(greatest(0,r.bytes-r.actual_bytes)),0) INTO held
      FROM chat.file_transfer_reservations r WHERE r.kind='download' AND r.account_id=ANY(accounts)
        AND r.created_at>=first_day AND r.state IN ('reserved','issued');
  END IF;
  RETURN NEXT;
END $$;

CREATE FUNCTION chat_private.validate_file_size(a text,n bigint,infra bigint) RETURNS bigint
LANGUAGE plpgsql STABLE SET search_path='' AS $$
DECLARE p jsonb:=chat_private.resources(a); cap bigint:=(p->'limits'->>'file_bytes')::bigint;
BEGIN
  IF n>cap THEN
    RAISE EXCEPTION USING MESSAGE=chat_private.resource_message(p,'file_bytes',n,cap),
      HINT='file_transfer_too_large',DETAIL=cap::text;
  END IF;
  RETURN least(cap,infra);
END $$;

CREATE FUNCTION chat_private.check_file_growth(a text,kind text,n bigint) RETURNS boolean
LANGUAGE plpgsql SET search_path='' AS $$
DECLARE p jsonb:=chat_private.resources(a); meter record;
  k text:=CASE kind WHEN 'upload' THEN 'storage_bytes' ELSE 'download_bytes' END;
BEGIN
  IF NOT coalesce((p->>'managed_files')::boolean,false) THEN RETURN false; END IF;
  IF kind='upload' AND n>(p->'limits'->>'file_bytes')::bigint THEN
    PERFORM chat_private.validate_file_size(a,n,NULL);
  END IF;
  IF p->'limits'->>k IS NOT NULL AND NOT coalesce((p->'observe') ? k,false) THEN
    PERFORM chat_private.resource_lock(p,k);
    SELECT * INTO meter FROM chat_private.file_meter(p,k);
    PERFORM chat_private.check_resource(p,k,meter.used+meter.held,n);
  END IF;
  RETURN true;
END $$;
DO $files$
BEGIN
  PERFORM pg_temp.resource_patch('chat.file_managed_upload_prepare(text,text,bigint,text)',
    $old$IF p_bytes>chat.file_transfer_parameter(cfg,'file_max_bytes') THEN$old$,
    $new$cfg:=jsonb_set(cfg,'{file_max_bytes}',to_jsonb(chat_private.validate_file_size(auth.uid()::text,p_bytes,
       chat.file_transfer_parameter(cfg,'file_max_bytes'))));
    IF p_bytes>chat.file_transfer_parameter(cfg,'file_max_bytes') THEN$new$);
  PERFORM pg_temp.resource_patch('chat.file_upload_request(jsonb,text)',
    'IF w.size_bytes>most THEN',
    'most:=chat_private.validate_file_size(holder.user_id::text,w.size_bytes,most);
    IF w.size_bytes>most THEN');
  -- Retain installation-wide safety and explicit room overrides. A pooled
  -- account uses the actual uploader, not each room receiving a reference.
  PERFORM pg_temp.resource_patch('chat.file_transfer_reserve(uuid,text,text,text,bigint,text)',
    'cap := chat.file_transfer_parameter(s,k);',
    $new$IF scope_name='account' AND chat_private.check_file_growth(p_account,p_kind,p_bytes) THEN CONTINUE; END IF;
        cap := chat.file_transfer_parameter(s,k);$new$);
  PERFORM pg_temp.resource_patch('chat.file_transfer_reference_guard()',
    $old$AND chat.file_transfer_usage('upload','account',NEW.account_id)+o.size_bytes>$old$,
    $new$AND NOT coalesce((chat_private.resources(NEW.account_id)->>'managed_files')::boolean,false)
           AND chat.file_transfer_usage('upload','account',NEW.account_id)+o.size_bytes>$new$);
END $files$;
DROP FUNCTION pg_temp.resource_patch(regprocedure,text,text);

CREATE TABLE chat_private.resource_warnings (
  subject text NOT NULL, metric text NOT NULL, cycle text NOT NULL, claimed_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(subject,metric)
);
ALTER TABLE chat_private.resource_warnings ENABLE ROW LEVEL SECURITY;
CREATE FUNCTION chat_private.resource_row(p jsonb,subject_id text,k text,used bigint,held bigint,claim boolean)
RETURNS jsonb LANGUAGE plpgsql SET search_path='' AS $$
DECLARE cap bigint:=(p->'limits'->>k)::bigint; total bigint:=used+held; reset_at timestamptz;
  hidden boolean:=subject_id LIKE 'pool:%' AND p ? 'report_keys' AND NOT (p->'report_keys' ? k);
  warning boolean:=false; tracked boolean:=coalesce((p->'observe') ? k,false); token text;
BEGIN
  IF k='download_bytes' THEN
    reset_at:=(date_trunc('month',now() AT TIME ZONE 'UTC')+interval '1 month') AT TIME ZONE 'UTC';
  END IF;
  -- A pooled limit can be enforced without exposing its report. Never consume a
  -- warning for a hidden meter. A single action gets only its own warning or refusal.
  IF hidden AND (p->>'notice_only' IS DISTINCT FROM 'true' OR tracked OR cap IS NULL) THEN
    RETURN '[]'::jsonb;
  END IF;
  IF claim AND cap IS NOT NULL AND k<>'file_bytes' THEN
    token:=cap::text||':'||coalesce(extract(epoch FROM reset_at)::text,'');
    IF total::numeric*5>=cap::numeric*4 THEN
      INSERT INTO chat_private.resource_warnings AS w(subject,metric,cycle) VALUES(subject_id,k,token)
        ON CONFLICT(subject,metric) DO UPDATE SET cycle=excluded.cycle,claimed_at=now()
          WHERE w.cycle<>excluded.cycle;
      warning:=FOUND;
    ELSIF reset_at IS NULL THEN
      DELETE FROM chat_private.resource_warnings WHERE subject=subject_id AND metric=k;
    END IF;
  END IF;
  IF hidden AND NOT warning AND total<cap THEN RETURN '[]'::jsonb; END IF;
  RETURN jsonb_build_object('key',k,'label',chat_private.resource_label(k),
    'unit',CASE WHEN right(k,6)='_bytes' THEN 'bytes' ELSE 'count' END,
    'used',used,'reserved',held,'limit',cap,'resets_at',reset_at,'shared',subject_id LIKE 'pool:%',
    'observe_only',tracked,'overage',CASE WHEN tracked THEN greatest(0,used-cap) ELSE 0 END,
    'action',p->'actions'->>k,'warning',warning,
    'message',CASE WHEN total>=cap OR warning THEN chat_private.resource_message(p,k,total,cap,total<cap) END);
END $$;

-- Narrow readers (for example, the create control) should neither scan file
-- history nor consume the one warning for a metric they do not render.
CREATE FUNCTION chat.resource_usage(p_group text DEFAULT NULL,p_claim boolean DEFAULT false,p_scope text DEFAULT 'all',p_keys text[] DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE a text:=auth.uid()::text; g chat.chats; p jsonb; k text; pool text; counts jsonb;
  items jsonb:='[]'; include_pool boolean; m record; max_file bigint; mine text:='account:'||a;
BEGIN
  IF a IS NULL OR NOT coalesce(identity.user_is_live(a),false) OR NOT coalesce(hooks.principal_session_valid(),false)
    THEN RAISE EXCEPTION '需要有效登录。' USING ERRCODE='42501'; END IF;
  p_keys:=array_remove(p_keys,NULL);
  IF p_scope IS NULL OR p_scope NOT IN ('personal','shared','all') THEN RAISE EXCEPTION 'Invalid scope'; END IF;
  IF p_group IS NOT NULL THEN
    SELECT * INTO g FROM chat.chats WHERE id=p_group AND kind='group' AND chat.is_chat_member(p_group,a);
    IF NOT FOUND THEN RAISE EXCEPTION '无法查看该群用量。' USING ERRCODE='42501'; END IF;
    p:=chat_private.group_policy(g);
    counts:=chat_private.group_counts(g.id);
    FOREACH k IN ARRAY ARRAY['group_members','group_agents','group_bots'] LOOP
      CONTINUE WHEN p_keys IS NOT NULL AND NOT k=ANY(p_keys);
      items:=items||chat_private.resource_row(p,'room:'||g.id,k,(counts->>k)::bigint,0,p_claim);
    END LOOP;
  ELSE
    p:=chat_private.resources(a);
    pool:=CASE WHEN p->>'shared'='true' THEN 'pool:'||(p->>'pool') ELSE mine END;
    include_pool:=p_scope='all' OR ((pool=mine)=(p_scope='personal'));
    IF include_pool AND p ? 'report_keys' AND pool<>mine THEN
      IF jsonb_typeof(p->'report_keys') IS DISTINCT FROM 'array'
        OR (p_scope='shared' AND (p_keys IS NULL OR NOT (p->'report_keys' ?& p_keys))) THEN
        RAISE EXCEPTION '无法查看此范围的用量。' USING ERRCODE='42501';
      END IF;
      p:=p||jsonb_build_object('notice_only',p_scope='all' AND
        (p_keys=ARRAY['agent_total'] OR (cardinality(p_keys)>0 AND p_keys <@ ARRAY['devices','tunnels'])));
      IF p->>'notice_only' IS DISTINCT FROM 'true' THEN
        -- Preserve personal counters alongside any pooled metrics this viewer may read.
        p_keys:=ARRAY(SELECT key FROM unnest(ARRAY['friends','groups_per_user','file_bytes','cloud_computers',
          'agent_total','devices','tunnels','storage_bytes','download_bytes']) key
          WHERE (p_keys IS NULL OR key=ANY(p_keys))
            AND (key IN ('friends','groups_per_user','file_bytes','cloud_computers') OR p->'report_keys' ? key));
      END IF;
    END IF;
    IF NOT p ? 'deployment' AND (p_keys IS NULL OR p_keys && ARRAY['devices','tunnels']) THEN
      SELECT jsonb_set(p,'{limits}',p->'limits'||jsonb_build_object('devices',l.max_machines,'tunnels',l.max_tunnel_machines))
        INTO p FROM identity.machine_limits_for(a::uuid) l;
    END IF;
    FOREACH k IN ARRAY ARRAY['agent_total','groups_per_user','friends'] LOOP
      CONTINUE WHEN p_keys IS NOT NULL AND NOT k=ANY(p_keys);
      IF (k='agent_total' AND NOT include_pool) OR (k<>'agent_total' AND p_scope='shared') THEN CONTINUE; END IF;
      items:=items||chat_private.resource_row(p,CASE WHEN k='agent_total' THEN pool ELSE mine END,
        k,chat_private.account_count(k,a,p),0,p_claim);
    END LOOP;
    IF p_scope<>'shared' THEN
      IF p ? 'cloud_computers' AND (p_keys IS NULL OR 'cloud_computers'=ANY(p_keys)) THEN
        items:=items||jsonb_build_object('key','cloud_computers','label','云电脑','unit','count',
          'reserved',0,'used',p->'cloud_computers'->'used','limit',p->'cloud_computers'->'limit',
          'shared',false,'warning',false,'message',null,'resets_at',null,'action',null,'observe_only',false,'overage',0);
      END IF;
      IF p_keys IS NULL OR 'file_bytes'=ANY(p_keys) THEN
        SELECT coalesce(max(s.size_bytes),0) INTO max_file FROM chat.file_transfer_storage s
          WHERE s.owner_account=a AND s.state<>'gone';
        items:=items||chat_private.resource_row(p,mine,'file_bytes',max_file,0,false);
      END IF;
    END IF;
    IF include_pool THEN
      IF p_keys IS NULL OR p_keys && ARRAY['devices','tunnels'] THEN
        SELECT count(*) AS devices,count(*) FILTER(WHERE tunnel) AS tunnels INTO m
          FROM chat_private.resource_machines(p,a::uuid);
        IF p_keys IS NULL OR 'devices'=ANY(p_keys) THEN
          items:=items||chat_private.resource_row(p,pool,'devices',m.devices,0,p_claim);
        END IF;
        IF p_keys IS NULL OR 'tunnels'=ANY(p_keys) THEN
          items:=items||chat_private.resource_row(p,pool,'tunnels',m.tunnels,0,p_claim);
        END IF;
      END IF;
      FOREACH k IN ARRAY ARRAY['storage_bytes','download_bytes'] LOOP
        CONTINUE WHEN p_keys IS NOT NULL AND NOT k=ANY(p_keys);
        SELECT * INTO m FROM chat_private.file_meter(p,k);
        items:=items||chat_private.resource_row(p,pool,k,m.used,m.held,p_claim);
      END LOOP;
    END IF;
  END IF;
  RETURN jsonb_build_object('items',items,'revision',p->'revision','expires_at',p->'expires_at',
    'evaluated_at',clock_timestamp(),'group_id',p_group,'plan_label',p->'plan_label',
    'can_manage',coalesce((p->>'can_manage')::boolean,false),
    'upgrade',CASE WHEN p_group IS NULL THEN p->'upgrade'
      WHEN (p->>'can_manage')::boolean THEN jsonb_build_object('team_group_members',p->'upgrade'->'team_group_members') END,
    'group_limits',jsonb_build_object('group_members',coalesce(p->'plan_group_members',p->'limits'->'group_members'),
      'group_agents',p->'limits'->'group_agents','group_bots',p->'limits'->'group_bots'));
END $$;
REVOKE ALL ON FUNCTION chat.resource_usage(text,boolean,text,text[]) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION chat.resource_usage(text,boolean,text,text[]) TO authenticated;
REVOKE ALL ON FUNCTION
  chat_private.resources(text),chat_private.resource_lock(jsonb,text),chat_private.resource_label(text),
  chat_private.resource_amount(bigint,text),chat_private.resource_message(jsonb,text,bigint,bigint,boolean),
  chat_private.check_resource(jsonb,text,bigint,bigint),chat_private.account_count(text,text,jsonb),
  chat_private.check_agent_growth(),chat_private.check_friend_growth(),chat_private.group_policy(chat.chats),
  chat_private.track_group_capacity(),chat_private.clean_replacement(),chat_private.reserve_group_replacement(text,text,text),
  chat_private.group_counts(text,text),chat_private.group_denial(text,text,boolean,text),
  chat_private.check_group_growth(text,text,boolean,text),chat_private.check_restored_memberships(),
  chat_private.invitation_capacity(),chat_private.resource_machines(jsonb,uuid),chat_private.file_meter(jsonb,text),
  chat_private.check_file_growth(text,text,bigint),chat_private.validate_file_size(text,bigint,bigint),
  chat_private.resource_row(jsonb,text,text,bigint,bigint,boolean)
FROM PUBLIC,anon,authenticated,service_role;
REVOKE ALL ON chat_private.group_origins,chat_private.resource_warnings,chat_private.replacement_seats
FROM PUBLIC,anon,authenticated,service_role;
NOTIFY pgrst,'reload schema';
