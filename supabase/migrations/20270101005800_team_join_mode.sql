-- A fourth joining mode, 'team': the people of the group's own organization get in directly, everyone else asks and a
-- manager approves. Who they are is an extension's answer: hooks.group_teammate(chat, person) is NULL when the group
-- belongs to no organization, which is every group until an extension replaces the hook. Such a group cannot choose
-- 'team', and one that already holds it (its owner has changed) admits as 'approval' does.
-- Invitations and members adding people are untouched. Rollback: ops/rollback-team-join-mode.sql.
SET LOCAL lock_timeout='5s';

CREATE FUNCTION hooks.group_teammate(p_chat_id text, p_user_id text) RETURNS boolean
LANGUAGE sql STABLE SET search_path TO 'pg_catalog'
AS $$ SELECT NULL::boolean $$;
REVOKE ALL ON FUNCTION hooks.group_teammate(text, text) FROM PUBLIC, anon, authenticated, service_role;

-- What a group's joining mode means for one person: 'open', 'approval' or 'invite_only'. Every path by which people get
-- in by themselves, and every answer telling someone outside how to get in, asks this, so none of them knows 'team'.
CREATE FUNCTION chat.join_mode_for(p_chat_id text, p_join_mode text, p_user_id text) RETURNS text
LANGUAGE sql STABLE SET search_path TO ''
AS $$
    SELECT CASE WHEN p_join_mode IS DISTINCT FROM 'team' THEN p_join_mode
                WHEN hooks.group_teammate(p_chat_id, p_user_id) THEN 'open'
                ELSE 'approval' END
$$;
REVOKE ALL ON FUNCTION chat.join_mode_for(text, text, text) FROM PUBLIC, anon, authenticated, service_role;

-- Whether the group belongs to an organization, so that 'team' means something in it.
CREATE FUNCTION chat.is_team_group(p_chat_id text) RETURNS boolean
LANGUAGE sql STABLE SET search_path TO ''
AS $$
    SELECT COALESCE((SELECT hooks.group_teammate(c.id, c.creator_user_id) IS NOT NULL
                       FROM chat.chats c WHERE c.id = p_chat_id), false)
$$;
REVOKE ALL ON FUNCTION chat.is_team_group(text) FROM PUBLIC, anon, authenticated, service_role;
-- No client calls these two; every function of an exposed schema declares a tier all the same.
SELECT identity.rate_limit('chat.join_mode_for', 'default');
SELECT identity.rate_limit('chat.is_team_group', 'default');

-- An earlier statement of this transaction may have left events pending, and such a table cannot be altered.
SET CONSTRAINTS ALL IMMEDIATE;
ALTER TABLE chat.chats DROP CONSTRAINT chats_join_mode_chk;
ALTER TABLE chat.chats ADD CONSTRAINT chats_join_mode_chk
    CHECK (join_mode = ANY (ARRAY['open'::text, 'team'::text, 'approval'::text, 'invite_only'::text]));

-- Edits the installed definition, so what later releases put into these functions stays; each function keeps its
-- client grants, which replacing it revokes (gg_revoke_public_execute_on_functions).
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
$from$coalesce(c.join_mode, 'open')$from$,
$to$chat.join_mode_for(c.id, c.join_mode, v_current_user_id)$to$, 1);
SELECT pg_temp.team_join_patch('chat.request_group_join(integer,text,text)',
$from$coalesce(c.join_mode, 'open')$from$,
$to$chat.join_mode_for(c.id, c.join_mode, v_uid)$to$, 2);
SELECT pg_temp.team_join_patch('chat.lookup_public_group(integer)',
$from$coalesce(c.join_mode, 'open')$from$,
$to$chat.join_mode_for(c.id, c.join_mode, v_current_user_id)$to$, 1);
SELECT pg_temp.team_join_patch('chat.search_discoverable_groups(text,integer)',
$from$c.join_mode,$from$,
$to$chat.join_mode_for(c.id, c.join_mode, v_uid),$to$, 1);
SELECT pg_temp.team_join_patch('chat.group_info_as(text,text)',
$from$'join_mode', v_group.join_mode,$from$,
$to$'join_mode', v_group.join_mode, 'team_group', chat.is_team_group(p_chat_id),$to$, 1);
SELECT pg_temp.team_join_patch('chat.update_group_as(text,jsonb,text)',
$from$NOT IN ('open','approval','invite_only') THEN$from$,
$to$NOT IN ('open','approval','invite_only')
        AND NOT (p_changes->>'join_mode' IS NOT DISTINCT FROM 'team' AND chat.is_team_group(p_chat_id)) THEN$to$, 1);
DROP FUNCTION pg_temp.team_join_patch(regprocedure, text, text, integer);
NOTIFY pgrst, 'reload schema';
