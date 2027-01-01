-- Takes 20270101002200_remove_invite_link_switch back: the switch column is ordinary again, update_group_as writes it and
-- the joining functions read it. It keeps the values it had while generated, so nothing gets more open: a group the
-- migration made invite-only stays invite-only with the switch off.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL search_path = pg_catalog;
SELECT pg_advisory_xact_lock(hashtextextended('gugu:foundation-install:v1', 0));
DO $order$
BEGIN
    IF (SELECT max(version) FROM gugu_install.releases WHERE version <> 'foundation-v1')
        IS DISTINCT FROM '20270101002200_remove_invite_link_switch' THEN
        RAISE EXCEPTION 'Rollback requires 20270101002200_remove_invite_link_switch as the latest release';
    END IF;
END $order$;

ALTER TABLE chat.chats ALTER COLUMN invite_link_enabled DROP EXPRESSION;
ALTER TABLE chat.chats ALTER COLUMN invite_link_enabled SET DEFAULT true;

-- Edits the installed definition, so what later releases put into these functions stays; each function keeps its
-- client grants, which replacing it revokes (gg_revoke_public_execute_on_functions).
CREATE FUNCTION pg_temp.invite_switch_restore(p_fn regprocedure, p_from text, p_to text, p_count integer) RETURNS void
LANGUAGE plpgsql AS $$
DECLARE definition text := pg_get_functiondef(p_fn); acl aclitem[]; permission record;
BEGIN
    IF (length(definition) - length(replace(definition, p_from, ''))) / length(p_from) <> p_count THEN
        RAISE EXCEPTION 'invite link switch: % does not read as expected at: %', p_fn, p_from;
    END IF;
    SELECT COALESCE(p.proacl, acldefault('f', p.proowner)) INTO acl FROM pg_proc p WHERE p.oid = p_fn;
    EXECUTE replace(definition, p_from, p_to);
    FOR permission IN SELECT grantee, bool_or(is_grantable) AS grantable
      FROM aclexplode(acl) WHERE privilege_type = 'EXECUTE' GROUP BY grantee LOOP
        EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO %s%s', p_fn,
            CASE WHEN permission.grantee = 0 THEN 'PUBLIC' ELSE quote_ident(pg_get_userbyid(permission.grantee)) END,
            CASE WHEN permission.grantable THEN ' WITH GRANT OPTION' ELSE '' END);
    END LOOP;
END $$;

SELECT pg_temp.invite_switch_restore('chat.join_public_group(integer,text)',
$from$    v_already boolean;
$from$,
$to$    v_already boolean;
    v_invite_link_enabled boolean;
$to$, 1);
SELECT pg_temp.invite_switch_restore('chat.join_public_group(integer,text)',
$from$coalesce(c.max_members, 100),$from$,
$to$coalesce(c.max_members, 100), coalesce(c.invite_link_enabled, true),$to$, 1);
SELECT pg_temp.invite_switch_restore('chat.join_public_group(integer,text)',
$from$v_max_members, v_join_mode$from$,
$to$v_max_members, v_invite_link_enabled, v_join_mode$to$, 1);
SELECT pg_temp.invite_switch_restore('chat.join_public_group(integer,text)',
$from$    -- 安全$from$,
$to$    if not v_already and v_invite_link_enabled is not true then
        raise exception 'group_self_serve_closed';
    end if;

    -- 安全$to$, 1);
SELECT pg_temp.invite_switch_restore('chat.request_group_join(integer,text,text)',
$from$    v_count integer;
$from$,
$to$    v_count integer;
    v_invite_link_enabled boolean;
$to$, 1);
SELECT pg_temp.invite_switch_restore('chat.request_group_join(integer,text,text)',
$from$coalesce(c.max_members, 100)
$from$,
$to$coalesce(c.max_members, 100), coalesce(c.invite_link_enabled, true)
$to$, 2);
SELECT pg_temp.invite_switch_restore('chat.request_group_join(integer,text,text)',
$from$v_mode, v_max
$from$,
$to$v_mode, v_max, v_invite_link_enabled
$to$, 2);
SELECT pg_temp.invite_switch_restore('chat.request_group_join(integer,text,text)',
$from$    if v_mode = 'invite_only'$from$,
$to$    if v_invite_link_enabled is not true then
        raise exception '邀请链接已关闭';
    end if;

    if v_mode = 'invite_only'$to$, 1);
SELECT pg_temp.invite_switch_restore('chat.request_group_join_by_id(integer,text)',
$from$    v_mode text;
$from$,
$to$    v_mode text;
    v_invite_link_enabled boolean;
$to$, 1);
SELECT pg_temp.invite_switch_restore('chat.request_group_join_by_id(integer,text)',
$from$coalesce(c.join_mode, 'open')
$from$,
$to$coalesce(c.join_mode, 'open'), coalesce(c.invite_link_enabled, true)
$to$, 1);
SELECT pg_temp.invite_switch_restore('chat.request_group_join_by_id(integer,text)',
$from$v_mode
$from$,
$to$v_mode, v_invite_link_enabled
$to$, 1);
SELECT pg_temp.invite_switch_restore('chat.request_group_join_by_id(integer,text)',
$from$    if v_mode = 'invite_only'$from$,
$to$    if v_invite_link_enabled is not true then
        raise exception 'group_self_serve_closed';
    end if;

    if v_mode = 'invite_only'$to$, 1);
SELECT pg_temp.invite_switch_restore('chat.update_group_as(text,jsonb,text)',
$from$    IF jsonb_typeof(p_changes) = 'object' AND p_changes ? 'invite_link_enabled' THEN
        RAISE EXCEPTION '邀请链接开关已下线：要关掉自己进群，请把加入方式改为仅邀请；设置未更改';
    END IF;
    IF jsonb_typeof(p_changes) IS DISTINCT FROM 'object' OR$from$,
$to$    IF jsonb_typeof(p_changes) IS DISTINCT FROM 'object' OR$to$, 1);
SELECT pg_temp.invite_switch_restore('chat.update_group_as(text,jsonb,text)',
$from$'agent_join_approval',$from$,
$to$'agent_join_approval','invite_link_enabled',$to$, 1);
SELECT pg_temp.invite_switch_restore('chat.update_group_as(text,jsonb,text)',
$from$        max_members = CASE$from$,
$to$        invite_link_enabled = CASE WHEN p_changes ? 'invite_link_enabled' THEN (p_changes->>'invite_link_enabled')::boolean ELSE invite_link_enabled END,
        max_members = CASE$to$, 1);
DROP FUNCTION pg_temp.invite_switch_restore(regprocedure, text, text, integer);

DELETE FROM gugu_install.releases WHERE version = '20270101002200_remove_invite_link_switch';
NOTIFY pgrst, 'reload schema';
COMMIT;
