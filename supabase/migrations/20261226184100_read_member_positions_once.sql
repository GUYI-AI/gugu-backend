-- Both reads already visit each active member. Take joined_seq from that row instead of
-- looking the same seat up by (chat_id, user_id) a second time for every member.
SET LOCAL search_path = pg_catalog;

-- Keep the public view's columns and grants intact. Derive the private projection from
-- its exact liveness and closed-seat filters. listRosters checks they stay in sync.
DO $positions$
DECLARE
    source text := pg_get_viewdef('chat.active_members'::regclass, false);
    marker constant text := 'm.conversation_deleted_at';
BEGIN
    IF length(source) - length(replace(source, marker, '')) <> length(marker) THEN
        RAISE EXCEPTION 'Unexpected chat.active_members definition';
    END IF;
    EXECUTE 'CREATE VIEW chat_private.active_seat_positions WITH (security_invoker = true) AS ' ||
        replace(source, marker, marker || ', m.joined_seq');
END $positions$;
REVOKE ALL ON chat_private.active_seat_positions FROM PUBLIC, anon, authenticated, service_role, gugu_files;

DO $edit$
DECLARE
    f record;
    def text;
    original text;
    replacement text;
    acl aclitem[];
    permission record;
BEGIN
    FOR f IN SELECT * FROM (VALUES
        ('chat.open_chat(text,bigint,jsonb,bigint)'::regprocedure, 's', 'FROM chat.active_members cm WHERE cm.chat_id = p_chat_id;'),
        ('chat.list_rosters(text[])'::regprocedure, 'm', 'JOIN chat.active_members cm ON cm.chat_id = r.id')
    ) AS reads(fn, alias_name, source) LOOP
        SELECT pg_get_functiondef(p.oid), coalesce(p.proacl, acldefault('f', p.proowner))
          INTO STRICT def, acl FROM pg_proc p WHERE p.oid = f.fn;
        original := format('(SELECT %1$s.joined_seq FROM chat.chat_members %1$s WHERE %1$s.chat_id = cm.chat_id AND %1$s.user_id = cm.user_id)', f.alias_name);
        replacement := replace(f.source, 'chat.active_members cm', 'chat_private.active_seat_positions cm');
        IF length(def) - length(replace(def, original, '')) <> length(original)
           OR length(def) - length(replace(def, f.source, '')) <> length(f.source) THEN
            RAISE EXCEPTION 'Unexpected member position source in %', f.fn;
        END IF;
        EXECUTE replace(replace(def, original, 'cm.joined_seq'), f.source, replacement);
        -- Replacing a function revokes these callers' EXECUTE grants. Restore only the grants it had.
        FOR permission IN SELECT grantee, bool_or(is_grantable) AS grantable
          FROM aclexplode(acl) WHERE privilege_type = 'EXECUTE'
            AND grantee IN (0, 'anon'::regrole::oid, 'authenticated'::regrole::oid) GROUP BY grantee LOOP
            EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO %s%s', f.fn,
                CASE WHEN permission.grantee = 0 THEN 'PUBLIC' ELSE quote_ident(pg_get_userbyid(permission.grantee)) END,
                CASE WHEN permission.grantable THEN ' WITH GRANT OPTION' ELSE '' END);
        END LOOP;
    END LOOP;
END $edit$;
