-- The group setting for invite links is gone: whether people get in by themselves is the joining mode alone.
-- A group with the link switched off becomes invite-only, which admits exactly the people it admitted before
-- (invitations and members adding people are untouched); no group gets more open.
-- The column stays, generated from the joining mode, because released clients read it to show a group's link and QR
-- code. Nothing can write it, and update_group_as refuses the key so that a client which still shows the switch says
-- why instead of seeming to save it.
-- Rollback: ops/rollback-remove-invite-link-switch.sql.
SET LOCAL lock_timeout='5s';

-- An earlier statement of this transaction may have left events pending, and such a table cannot be altered.
SET CONSTRAINTS ALL IMMEDIATE;
-- One statement over every group with its link off, so nothing tells members about it: the triggers that would work one
-- group at a time and hold every conversation lock to the end, which takes longer than a release may when there are many
-- such groups. Nothing is lost: a client reads the joining mode again when it next reads the group, and the server
-- decides who may join. The two room-changed triggers name the column and are made again below; the other two are off.
DROP TRIGGER chats_room_changed ON chat.chats;
DROP TRIGGER chats_room_changed_noted ON chat.chats;
ALTER TABLE chat.chats DISABLE TRIGGER chats_meta_broadcast_trg;
ALTER TABLE chat.chats DISABLE TRIGGER chats_publish_account_revision;
UPDATE chat.chats SET join_mode='invite_only'
 WHERE kind='group' AND invite_link_enabled IS NOT TRUE AND join_mode<>'invite_only';
ALTER TABLE chat.chats ENABLE TRIGGER chats_meta_broadcast_trg;
ALTER TABLE chat.chats ENABLE TRIGGER chats_publish_account_revision;

ALTER TABLE chat.chats DROP COLUMN invite_link_enabled;
ALTER TABLE chat.chats ADD COLUMN invite_link_enabled boolean NOT NULL
    GENERATED ALWAYS AS (join_mode <> 'invite_only') STORED;
GRANT SELECT(invite_link_enabled) ON TABLE chat.chats TO authenticated;
-- Both as they were: they name the column, so they had to go with it.
CREATE CONSTRAINT TRIGGER chats_room_changed AFTER UPDATE ON chat.chats DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN (((((((((((((((((new.status IS DISTINCT FROM old.status) OR (new.group_prompt IS DISTINCT FROM old.group_prompt)) OR (new.default_agent_type IS DISTINCT FROM old.default_agent_type)) OR (new.name IS DISTINCT FROM old.name)) OR (new.description IS DISTINCT FROM old.description)) OR (new.max_members IS DISTINCT FROM old.max_members)) OR (new.allow_member_invite IS DISTINCT FROM old.allow_member_invite)) OR (new.invite_link_enabled IS DISTINCT FROM old.invite_link_enabled)) OR (new.agent_join_approval IS DISTINCT FROM old.agent_join_approval)) OR (new.join_mode IS DISTINCT FROM old.join_mode)) OR (new.avatar_url IS DISTINCT FROM old.avatar_url)) OR (new.is_discoverable IS DISTINCT FROM old.is_discoverable)) OR (new.agent_flood_threshold IS DISTINCT FROM old.agent_flood_threshold)) OR (new.join_token IS DISTINCT FROM old.join_token)) OR (new.creator_user_id IS DISTINCT FROM old.creator_user_id)) OR (new.pinned_message_id IS DISTINCT FROM old.pinned_message_id))) EXECUTE FUNCTION chat.flush_chat_events_on_commit();
CREATE TRIGGER chats_room_changed_noted AFTER UPDATE ON chat.chats FOR EACH ROW WHEN (((((((((((((((((new.status IS DISTINCT FROM old.status) OR (new.group_prompt IS DISTINCT FROM old.group_prompt)) OR (new.default_agent_type IS DISTINCT FROM old.default_agent_type)) OR (new.name IS DISTINCT FROM old.name)) OR (new.description IS DISTINCT FROM old.description)) OR (new.max_members IS DISTINCT FROM old.max_members)) OR (new.allow_member_invite IS DISTINCT FROM old.allow_member_invite)) OR (new.invite_link_enabled IS DISTINCT FROM old.invite_link_enabled)) OR (new.agent_join_approval IS DISTINCT FROM old.agent_join_approval)) OR (new.join_mode IS DISTINCT FROM old.join_mode)) OR (new.avatar_url IS DISTINCT FROM old.avatar_url)) OR (new.is_discoverable IS DISTINCT FROM old.is_discoverable)) OR (new.agent_flood_threshold IS DISTINCT FROM old.agent_flood_threshold)) OR (new.join_token IS DISTINCT FROM old.join_token)) OR (new.creator_user_id IS DISTINCT FROM old.creator_user_id)) OR (new.pinned_message_id IS DISTINCT FROM old.pinned_message_id))) EXECUTE FUNCTION chat.note_chat_change();

-- Edits the installed definition, so what later releases put into these functions stays; each function keeps its
-- client grants, which replacing it revokes (gg_revoke_public_execute_on_functions).
CREATE FUNCTION pg_temp.invite_switch_patch(p_fn regprocedure, p_from text, p_to text, p_count integer) RETURNS void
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

SELECT pg_temp.invite_switch_patch('chat.join_public_group(integer,text)',
$from$    if not v_already and v_invite_link_enabled is not true then
        raise exception 'group_self_serve_closed';
    end if;

    -- 安全$from$,
$to$    -- 安全$to$, 1);
SELECT pg_temp.invite_switch_patch('chat.join_public_group(integer,text)',
$from$v_max_members, v_invite_link_enabled, v_join_mode$from$,
$to$v_max_members, v_join_mode$to$, 1);
SELECT pg_temp.invite_switch_patch('chat.join_public_group(integer,text)',
$from$coalesce(c.max_members, 100), coalesce(c.invite_link_enabled, true),$from$,
$to$coalesce(c.max_members, 100),$to$, 1);
SELECT pg_temp.invite_switch_patch('chat.join_public_group(integer,text)',
$from$    v_already boolean;
    v_invite_link_enabled boolean;
$from$,
$to$    v_already boolean;
$to$, 1);
SELECT pg_temp.invite_switch_patch('chat.request_group_join(integer,text,text)',
$from$    if v_invite_link_enabled is not true then
        raise exception '邀请链接已关闭';
    end if;

    if v_mode = 'invite_only'$from$,
$to$    if v_mode = 'invite_only'$to$, 1);
SELECT pg_temp.invite_switch_patch('chat.request_group_join(integer,text,text)',
$from$v_mode, v_max, v_invite_link_enabled
$from$,
$to$v_mode, v_max
$to$, 2);
SELECT pg_temp.invite_switch_patch('chat.request_group_join(integer,text,text)',
$from$coalesce(c.max_members, 100), coalesce(c.invite_link_enabled, true)
$from$,
$to$coalesce(c.max_members, 100)
$to$, 2);
SELECT pg_temp.invite_switch_patch('chat.request_group_join(integer,text,text)',
$from$    v_count integer;
    v_invite_link_enabled boolean;
$from$,
$to$    v_count integer;
$to$, 1);
SELECT pg_temp.invite_switch_patch('chat.request_group_join_by_id(integer,text)',
$from$    if v_invite_link_enabled is not true then
        raise exception 'group_self_serve_closed';
    end if;

    if v_mode = 'invite_only'$from$,
$to$    if v_mode = 'invite_only'$to$, 1);
SELECT pg_temp.invite_switch_patch('chat.request_group_join_by_id(integer,text)',
$from$v_mode, v_invite_link_enabled
$from$,
$to$v_mode
$to$, 1);
SELECT pg_temp.invite_switch_patch('chat.request_group_join_by_id(integer,text)',
$from$coalesce(c.join_mode, 'open'), coalesce(c.invite_link_enabled, true)
$from$,
$to$coalesce(c.join_mode, 'open')
$to$, 1);
SELECT pg_temp.invite_switch_patch('chat.request_group_join_by_id(integer,text)',
$from$    v_mode text;
    v_invite_link_enabled boolean;
$from$,
$to$    v_mode text;
$to$, 1);
SELECT pg_temp.invite_switch_patch('chat.update_group_as(text,jsonb,text)',
$from$        invite_link_enabled = CASE WHEN p_changes ? 'invite_link_enabled' THEN (p_changes->>'invite_link_enabled')::boolean ELSE invite_link_enabled END,
        max_members = CASE$from$,
$to$        max_members = CASE$to$, 1);
SELECT pg_temp.invite_switch_patch('chat.update_group_as(text,jsonb,text)',
$from$'agent_join_approval','invite_link_enabled',$from$,
$to$'agent_join_approval',$to$, 1);
SELECT pg_temp.invite_switch_patch('chat.update_group_as(text,jsonb,text)',
$from$    IF jsonb_typeof(p_changes) IS DISTINCT FROM 'object' OR$from$,
$to$    IF jsonb_typeof(p_changes) = 'object' AND p_changes ? 'invite_link_enabled' THEN
        RAISE EXCEPTION '邀请链接开关已下线：要关掉自己进群，请把加入方式改为仅邀请；设置未更改';
    END IF;
    IF jsonb_typeof(p_changes) IS DISTINCT FROM 'object' OR$to$, 1);
DROP FUNCTION pg_temp.invite_switch_patch(regprocedure, text, text, integer);
NOTIFY pgrst, 'reload schema';
