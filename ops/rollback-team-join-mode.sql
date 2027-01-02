-- Takes 20270101005800_team_join_mode back. A group set to 'team' becomes approval: that admits nobody who was not
-- admitted before, and its organization's people ask like everyone else. An extension that replaced
-- hooks.group_teammate has to be rolled back first.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL search_path = pg_catalog;
SELECT pg_advisory_xact_lock(hashtextextended('gugu:foundation-install:v1', 0));
DO $order$
BEGIN
    IF (SELECT max(version) FROM gugu_install.releases WHERE version <> 'foundation-v1')
        IS DISTINCT FROM '20270101005800_team_join_mode' THEN
        RAISE EXCEPTION 'Rollback requires 20270101005800_team_join_mode as the latest release';
    END IF;
END $order$;

CREATE FUNCTION pg_temp.team_join_patch(p_fn regprocedure, p_from text, p_to text, p_count integer) RETURNS void
LANGUAGE plpgsql AS $$
DECLARE definition text := pg_get_functiondef(p_fn); acl aclitem[]; permission record;
BEGIN
    IF (length(definition) - length(replace(definition, p_from, ''))) / length(p_from) <> p_count THEN
        RAISE EXCEPTION 'team join mode: % does not read as expected at: %', p_fn, p_from;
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

SELECT pg_temp.team_join_patch('chat.join_public_group(integer,text)',
$from$chat.join_mode_for(c.id, c.join_mode, v_current_user_id)$from$,
$to$coalesce(c.join_mode, 'open')$to$, 1);
SELECT pg_temp.team_join_patch('chat.request_group_join(integer,text,text)',
$from$chat.join_mode_for(c.id, c.join_mode, v_uid)$from$,
$to$coalesce(c.join_mode, 'open')$to$, 2);
SELECT pg_temp.team_join_patch('chat.lookup_public_group(integer)',
$from$chat.join_mode_for(c.id, c.join_mode, v_current_user_id)$from$,
$to$coalesce(c.join_mode, 'open')$to$, 1);
SELECT pg_temp.team_join_patch('chat.search_discoverable_groups(text,integer)',
$from$chat.join_mode_for(c.id, c.join_mode, v_uid),$from$,
$to$c.join_mode,$to$, 1);
SELECT pg_temp.team_join_patch('chat.group_info_as(text,text)',
$from$'join_mode', v_group.join_mode, 'team_group', chat.is_team_group(p_chat_id),$from$,
$to$'join_mode', v_group.join_mode,$to$, 1);
SELECT pg_temp.team_join_patch('chat.update_group_as(text,jsonb,text)',
$from$NOT IN ('open','approval','invite_only')
        AND NOT (p_changes->>'join_mode' IS NOT DISTINCT FROM 'team' AND chat.is_team_group(p_chat_id)) THEN$from$,
$to$NOT IN ('open','approval','invite_only') THEN$to$, 1);
DROP FUNCTION pg_temp.team_join_patch(regprocedure, text, text, integer);

UPDATE chat.chats SET join_mode = 'approval' WHERE join_mode = 'team';
SET CONSTRAINTS ALL IMMEDIATE;
ALTER TABLE chat.chats DROP CONSTRAINT chats_join_mode_chk;
ALTER TABLE chat.chats ADD CONSTRAINT chats_join_mode_chk
    CHECK (join_mode = ANY (ARRAY['open'::text, 'approval'::text, 'invite_only'::text]));
DELETE FROM identity.rate_functions WHERE function IN ('chat.join_mode_for', 'chat.is_team_group');
DROP FUNCTION chat.is_team_group(text);
DROP FUNCTION chat.join_mode_for(text, text, text);
DROP FUNCTION hooks.group_teammate(text, text);
DELETE FROM gugu_install.releases WHERE version = '20270101005800_team_join_mode';
NOTIFY pgrst, 'reload schema';
COMMIT;
