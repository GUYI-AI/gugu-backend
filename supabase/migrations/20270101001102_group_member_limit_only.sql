-- A group is no longer capped on agents apart from its members; a policy that still names that cap is ignored. The
-- sentence for a full group can now carry the policy's own next step (actions.group_members), except where the group's
-- lower setting is what binds. Groups still at the old default of 100 members follow their plan.
-- A group is its owner's, whoever made it: how many groups an account may have and how large each may be are counted and
-- measured by the owner now. group_origins.account_id, the maker, is no longer read or written; the column goes in a later
-- release, once every extension that read it is installed. Outside a shared pool an agent is called 智能体.
-- Rollback: ops/rollback-group-member-limit-only.sql.
SET LOCAL lock_timeout='5s';

CREATE OR REPLACE FUNCTION chat_private.resource_label(k text) RETURNS text
LANGUAGE sql IMMUTABLE SET search_path='' AS $$
  SELECT CASE k WHEN 'agent_total' THEN '智能体' WHEN 'groups_per_user' THEN '我是群主的群'
    WHEN 'friends' THEN '好友' WHEN 'group_members' THEN '群成员'
    WHEN 'group_bots' THEN '群机器人' WHEN 'devices' THEN '接入设备' WHEN 'tunnels' THEN '远程隧道接入'
    WHEN 'storage_bytes' THEN '文件存储' WHEN 'download_bytes' THEN '本月下载' WHEN 'file_bytes' THEN '单个文件' END
$$;

CREATE OR REPLACE FUNCTION chat_private.resource_message(p jsonb,k text,used bigint,cap bigint,warning boolean DEFAULT false)
RETURNS text LANGUAGE sql STABLE SET search_path='' AS $$
  SELECT CASE
    WHEN k='group_members' AND used>cap THEN
      '群里有 '||used||' 人，上限 '||cap||' 人。已在群里的不受影响，暂时不能再加。'||coalesce(p->'actions'->>k,'')
    WHEN k='friends' AND used>cap THEN
      '好友 '||used||' 个，上限 '||cap||' 个。已有的照常联系。先删除不常联系的再添加。'
    WHEN k='devices' AND used>cap THEN
      CASE WHEN p->>'shared'='true' THEN '团队' ELSE '' END||
      '接入设备 '||used||' 台，上限 '||cap||' 台。已接的照常用，暂时不能再加。'||
      coalesce(p->'actions'->>k,'移除不用的设备。')
    WHEN k='group_members' AND NOT warning THEN '群已满（'||used||'/'||cap||'）。'||
      CASE WHEN NOT coalesce((p->>'can_manage')::boolean,false) THEN '请联系群管理员。'
        WHEN coalesce((p->>'lower_max')::boolean,false) THEN '移除成员，或调高成员上限。'
        ELSE '移除成员后再添加。' END||coalesce(p->'actions'->>k,'')
    WHEN k='download_bytes' AND NOT warning AND NOT coalesce((p->'observe') ? k,false) AND used>=cap THEN
      '本月下载已用完（'||chat_private.resource_amount(used,k)||'/'||chat_private.resource_amount(cap,k)||'），'||
      to_char(date_trunc('month',now() AT TIME ZONE 'UTC')+interval '1 month','YYYY-MM-DD"T"HH24:MI:SS"Z"')||' 恢复。'
    WHEN k='file_bytes' THEN
      '文件 '||chat_private.resource_amount(used,k)||'，单个文件最大 '||chat_private.resource_amount(cap,k)||'。请压缩或拆分后上传。'
    WHEN k='storage_bytes' AND used>=cap AND p->>'shared' IS DISTINCT FROM 'true' THEN
      '你的文件存储已满（'||chat_private.resource_amount(used,k)||'/'||chat_private.resource_amount(cap,k)
        ||'），暂时传不了新文件。请清理不用的文件再上传。'
    ELSE CASE WHEN p->>'shared'='true' AND k='agent_total' THEN '团队数字员工'
         WHEN p->>'shared'='true' AND k IN ('storage_bytes','download_bytes','devices','tunnels')
         THEN '团队'||chat_private.resource_label(k) ELSE chat_private.resource_label(k) END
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
      WHEN 'group_bots' THEN '请移出不用的机器人。'
      WHEN 'devices' THEN '请移除不用的设备。' WHEN 'tunnels' THEN '请改用 SSH 或移除不用的隧道。'
      WHEN 'storage_bytes' THEN '请清理不用的文件再上传。'
      WHEN 'download_bytes' THEN CASE WHEN warning THEN '请留意剩余下载量。'
        ELSE '下次重置时间为 '||to_char(date_trunc('month',now() AT TIME ZONE 'UTC')+interval '1 month','YYYY-MM-DD"T"HH24:MI:SS"Z"')||'。' END END) END
  END
$$;

-- The account a group counts against and whose plan measures it: its owner now, since a transfer moves creator_user_id
-- with the seat. A digital employee's groups are its owner's.
CREATE FUNCTION chat_private.group_payer(p_creator text) RETURNS text
LANGUAGE sql STABLE SET search_path='' AS $$
  SELECT coalesce((SELECT coalesce(u.owner_user_id,u.id) FROM identity.users u WHERE u.id=p_creator),p_creator)
$$;
REVOKE ALL ON FUNCTION chat_private.group_payer(text) FROM PUBLIC,anon,authenticated,service_role;

CREATE INDEX idx_chats_group_owner ON chat.chats (creator_user_id) WHERE kind='group';

CREATE OR REPLACE FUNCTION chat_private.account_count(k text,a text,p jsonb) RETURNS bigint
LANGUAGE sql STABLE SET search_path='' AS $$
  SELECT CASE k
    WHEN 'agent_total' THEN (SELECT count(*) FROM identity.users u
      WHERE u.type='agent' AND u.removed_at IS NULL AND u.session_archived_at IS NULL
        AND u.owner_user_id IN (SELECT jsonb_array_elements_text(p->'accounts')))
    WHEN 'groups_per_user' THEN (SELECT count(*) FROM chat.chats c
      WHERE c.kind='group' AND c.status<>'archived'
        AND c.creator_user_id=ANY(ARRAY(SELECT a UNION ALL SELECT u.id FROM identity.users u WHERE u.owner_user_id=a)))
    WHEN 'friends' THEN (SELECT count(*) FROM identity.active_friendships f
       JOIN identity.users x ON x.id=f.user_a_id JOIN identity.users y ON y.id=f.user_b_id
       WHERE a IN (f.user_a_id,f.user_b_id) AND x.type='human' AND y.type='human') END
$$;

CREATE OR REPLACE FUNCTION chat_private.track_group_capacity() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE a text; p jsonb; cap integer; custom boolean;
BEGIN
  IF NEW.kind<>'group' OR (TG_OP='UPDATE' AND NEW.status='archived') THEN RETURN NEW; END IF;
  IF TG_OP='INSERT' THEN
    custom:=NEW.max_members<>2147483647;
    INSERT INTO chat_private.group_origins(chat_id,custom_max) VALUES (NEW.id,custom);
  ELSE
    SELECT custom_max INTO custom FROM chat_private.group_origins WHERE chat_id=NEW.id;
    IF NEW.max_members IS DISTINCT FROM OLD.max_members THEN
      custom:=true;
      UPDATE chat_private.group_origins SET custom_max=true WHERE chat_id=NEW.id;
    END IF;
  END IF;
  a:=chat_private.group_payer(NEW.creator_user_id);
  IF a IS NULL THEN RETURN NEW; END IF;
  p:=chat_private.resources(a);
  IF NEW.status<>'archived' AND (TG_OP='INSERT' OR OLD.status='archived')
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
CREATE OR REPLACE FUNCTION chat_private.group_policy(g chat.chats) RETURNS jsonb
LANGUAGE plpgsql STABLE SET search_path='' AS $$
DECLARE origin chat_private.group_origins; p jsonb; cap integer; payer text;
BEGIN
  IF g.kind='topic' THEN
    SELECT c.* INTO g FROM chat.chats c WHERE c.id=g.source_chat_id;
  END IF;
  SELECT * INTO origin FROM chat_private.group_origins WHERE chat_id=g.id;
  payer:=chat_private.group_payer(g.creator_user_id);
  IF payer IS NULL THEN
    RETURN jsonb_build_object('limits',jsonb_build_object('group_members',g.max_members));
  END IF;
  p:=chat_private.resources(payer);
  cap:=(p->'limits'->>'group_members')::integer;
  p:=p||jsonb_build_object('plan_group_members',cap,'can_manage',EXISTS(
    SELECT FROM chat.active_members m WHERE m.chat_id=g.id AND m.user_id=auth.uid()::text AND m.role IN ('admin','owner')),
    'lower_max',origin.custom_max IS TRUE AND (cap IS NULL OR g.max_members<cap));
  -- The group's own lower cap is what binds then, so the plan's advice does not apply.
  IF (p->>'lower_max')::boolean THEN p:=p#-'{actions,group_members}'; END IF;
  IF origin.custom_max IS TRUE THEN cap:=least(cap,g.max_members); END IF;
  RETURN jsonb_set(p,'{limits,group_members}',coalesce(to_jsonb(cap),'null'::jsonb));
END $$;

CREATE OR REPLACE FUNCTION chat_private.group_counts(room text,excluding text DEFAULT NULL) RETURNS jsonb
LANGUAGE sql STABLE SET search_path='' AS $$
  SELECT jsonb_build_object('group_members',count(*),'group_bots',count(*) FILTER(WHERE u.type='agent' AND identity.is_bot(m.user_id)))
  FROM chat.active_members m JOIN identity.users u ON u.id=m.user_id
  WHERE m.chat_id=room AND m.user_id IS DISTINCT FROM excluding AND u.session_archived_at IS NULL
$$;

CREATE OR REPLACE FUNCTION chat_private.group_denial(room text,joining text,restoring boolean DEFAULT false,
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

CREATE OR REPLACE FUNCTION chat_private.check_group_growth(room text,joining text,restoring boolean DEFAULT false,
  legacy text DEFAULT 'member_limit_reached') RETURNS void
LANGUAGE plpgsql SET search_path='' AS $$
DECLARE denial text;
BEGIN
  IF NOT EXISTS(SELECT FROM chat.chats WHERE id=room AND kind='group') THEN RETURN; END IF;
  PERFORM chat.lock_lines(ARRAY[room]);
  PERFORM 1 FROM chat.chats WHERE id=room FOR NO KEY UPDATE;
  -- As before: a retained member takes its seat back unless the plan itself caps this group.
  IF restoring AND NOT EXISTS (
    SELECT FROM chat.chats c, chat_private.group_policy(c) AS p WHERE c.id=$1
      AND coalesce(p->>'plan_group_members',p->'limits'->>'group_bots') IS NOT NULL
  ) THEN RETURN; END IF;
  IF NOT restoring THEN
    DELETE FROM chat_private.replacement_seats r WHERE r.tx=pg_current_xact_id_if_assigned()
      AND r.room=$1 AND r.joining=$2 AND NOT chat.is_chat_member(r.room,r.leaving);
    IF FOUND THEN RETURN; END IF;
  END IF;
  denial:=chat_private.group_denial(room,joining,restoring,legacy);
  IF denial IS NOT NULL THEN RAISE EXCEPTION '%',denial USING ERRCODE='23514',HINT='resource_limit'; END IF;
END $$;

CREATE OR REPLACE FUNCTION chat_private.invitation_capacity() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
BEGIN
  IF EXISTS (SELECT FROM chat.chats c, chat_private.group_policy(c) AS p WHERE c.id=NEW.chat_id
    AND coalesce(p->>'plan_group_members',p->'limits'->>'group_bots') IS NOT NULL) THEN
    PERFORM chat_private.check_group_growth(NEW.chat_id,NEW.invitee_user_id);
  END IF;
  RETURN NEW;
END $$;

CREATE OR REPLACE FUNCTION chat.resource_usage(p_group text DEFAULT NULL,p_claim boolean DEFAULT false,p_scope text DEFAULT 'all',p_keys text[] DEFAULT NULL)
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
    FOREACH k IN ARRAY ARRAY['group_members','group_bots'] LOOP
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
      'group_bots',p->'limits'->'group_bots'));
END $$;
GRANT EXECUTE ON FUNCTION chat.resource_usage(text,boolean,text,text[]) TO authenticated;

-- Every group made before the plan limits still carries the old default of 100 members as if its owner had chosen it,
-- so no plan could raise it. Those still at 100 now follow their plan, as a group made today does. Any other number is
-- somebody's choice and stays. The list is kept for the rollback.
CREATE TABLE chat_private.released_member_limits (chat_id text PRIMARY KEY);
ALTER TABLE chat_private.released_member_limits ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON chat_private.released_member_limits FROM PUBLIC,anon,authenticated,service_role;
INSERT INTO chat_private.released_member_limits
  SELECT c.id FROM chat.chats c JOIN chat_private.group_origins o ON o.chat_id=c.id
   WHERE c.kind='group' AND o.account_id IS NULL AND o.custom_max AND c.max_members=100;
-- One statement over every old group, so its row triggers are off for it. The origin trigger would record the change as the
-- owner's own cap, and refuse it under a capped plan. The other four tell members the room changed, one group at a time
-- and holding every conversation lock to the end, which takes longer than a release may on a database with many groups.
-- Nothing is lost by not telling: a client reads a group's cap again when it next reads the group.
ALTER TABLE chat.chats DISABLE TRIGGER chats_resource_origin;
ALTER TABLE chat.chats DISABLE TRIGGER chats_room_changed;
ALTER TABLE chat.chats DISABLE TRIGGER chats_room_changed_noted;
ALTER TABLE chat.chats DISABLE TRIGGER chats_meta_broadcast_trg;
ALTER TABLE chat.chats DISABLE TRIGGER chats_publish_account_revision;
UPDATE chat.chats c SET max_members=2147483647 FROM chat_private.released_member_limits r WHERE r.chat_id=c.id;
UPDATE chat_private.group_origins o SET custom_max=false FROM chat_private.released_member_limits r WHERE r.chat_id=o.chat_id;
ALTER TABLE chat.chats ENABLE TRIGGER chats_resource_origin;
ALTER TABLE chat.chats ENABLE TRIGGER chats_room_changed;
ALTER TABLE chat.chats ENABLE TRIGGER chats_room_changed_noted;
ALTER TABLE chat.chats ENABLE TRIGGER chats_meta_broadcast_trg;
ALTER TABLE chat.chats ENABLE TRIGGER chats_publish_account_revision;
NOTIFY pgrst,'reload schema';
