-- Takes 20270101001102_group_member_limit_only back: agents inside a group have their own cap again, a full group's sentence no longer
-- carries the policy's next step, and released groups nobody has changed since are capped at 100 again. Groups count
-- against the account that made them again; a group made since the release is given to whoever owns it now.
-- An extension that no longer reads group_origins.account_id is rolled back before this.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL search_path = pg_catalog;
SELECT pg_advisory_xact_lock(hashtextextended('gugu:foundation-install:v1', 0));
DO $order$
BEGIN
    IF (SELECT max(version) FROM gugu_install.releases WHERE version <> 'foundation-v1')
        IS DISTINCT FROM '20270101001102_group_member_limit_only' THEN
        RAISE EXCEPTION 'Rollback requires 20270101001102_group_member_limit_only as the latest release';
    END IF;
END $order$;

CREATE OR REPLACE FUNCTION chat_private.resource_label(k text) RETURNS text
LANGUAGE sql IMMUTABLE SET search_path='' AS $$
  SELECT CASE k WHEN 'agent_total' THEN '数字员工' WHEN 'groups_per_user' THEN '自己建的群'
    WHEN 'friends' THEN '好友' WHEN 'group_members' THEN '群成员' WHEN 'group_agents' THEN '群内数字员工'
    WHEN 'group_bots' THEN '群机器人' WHEN 'devices' THEN '接入设备' WHEN 'tunnels' THEN '远程隧道接入'
    WHEN 'storage_bytes' THEN '文件存储' WHEN 'download_bytes' THEN '本月下载' WHEN 'file_bytes' THEN '单个文件' END
$$;

CREATE OR REPLACE FUNCTION chat_private.resource_message(p jsonb,k text,used bigint,cap bigint,warning boolean DEFAULT false)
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

CREATE OR REPLACE FUNCTION chat_private.account_count(k text,a text,p jsonb) RETURNS bigint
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

CREATE OR REPLACE FUNCTION chat_private.track_group_capacity() RETURNS trigger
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
CREATE OR REPLACE FUNCTION chat_private.group_policy(g chat.chats) RETURNS jsonb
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

CREATE OR REPLACE FUNCTION chat_private.group_counts(room text,excluding text DEFAULT NULL) RETURNS jsonb
LANGUAGE sql STABLE SET search_path='' AS $$
  SELECT jsonb_build_object('group_members',count(*),'group_agents',count(*) FILTER(WHERE u.type='agent'),
    'group_bots',count(*) FILTER(WHERE u.type='agent' AND identity.is_bot(m.user_id)))
  FROM chat.active_members m JOIN identity.users u ON u.id=m.user_id
  WHERE m.chat_id=room AND m.user_id IS DISTINCT FROM excluding AND u.session_archived_at IS NULL
$$;

CREATE OR REPLACE FUNCTION chat_private.group_denial(room text,joining text,restoring boolean DEFAULT false,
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

CREATE OR REPLACE FUNCTION chat_private.check_group_growth(room text,joining text,restoring boolean DEFAULT false,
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

CREATE OR REPLACE FUNCTION chat_private.invitation_capacity() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
BEGIN
  IF EXISTS (SELECT FROM chat.chats c LEFT JOIN chat_private.group_origins o ON o.chat_id=c.id
    WHERE c.id=NEW.chat_id AND (chat_private.resources(coalesce(o.account_id,c.creator_user_id))->'limits')
      ?| ARRAY['group_members','group_agents','group_bots']) THEN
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
GRANT EXECUTE ON FUNCTION chat.resource_usage(text,boolean,text,text[]) TO authenticated;

-- Give back the old default to the released groups nobody has set a number for since. As in the release, one statement
-- over every such group with its row triggers off, so that it does not tell every member of each group it changes.
ALTER TABLE chat.chats DISABLE TRIGGER chats_resource_origin;
ALTER TABLE chat.chats DISABLE TRIGGER chats_room_changed;
ALTER TABLE chat.chats DISABLE TRIGGER chats_room_changed_noted;
ALTER TABLE chat.chats DISABLE TRIGGER chats_meta_broadcast_trg;
ALTER TABLE chat.chats DISABLE TRIGGER chats_publish_account_revision;
WITH back AS (
  UPDATE chat.chats c SET max_members=100 FROM chat_private.released_member_limits r, chat_private.group_origins o
   WHERE r.chat_id=c.id AND o.chat_id=c.id AND c.max_members=2147483647 AND NOT o.custom_max RETURNING c.id)
UPDATE chat_private.group_origins o SET custom_max=true FROM back WHERE back.id=o.chat_id;
ALTER TABLE chat.chats ENABLE TRIGGER chats_resource_origin;
ALTER TABLE chat.chats ENABLE TRIGGER chats_room_changed;
ALTER TABLE chat.chats ENABLE TRIGGER chats_room_changed_noted;
ALTER TABLE chat.chats ENABLE TRIGGER chats_meta_broadcast_trg;
ALTER TABLE chat.chats ENABLE TRIGGER chats_publish_account_revision;
DROP TABLE chat_private.released_member_limits;
UPDATE chat_private.group_origins o SET account_id=chat_private.group_payer(c.creator_user_id)
  FROM chat.chats c, gugu_install.releases r
 WHERE c.id=o.chat_id AND o.account_id IS NULL AND r.version='20270101001102_group_member_limit_only'
   AND c.created_at>=r.installed_at;
DROP INDEX chat.idx_chats_group_owner;
DROP FUNCTION chat_private.group_payer(text);

DELETE FROM gugu_install.releases WHERE version = '20270101001102_group_member_limit_only';
NOTIFY pgrst,'reload schema';
COMMIT;
