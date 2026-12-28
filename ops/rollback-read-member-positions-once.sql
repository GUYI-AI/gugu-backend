-- Restore the per-seat lookups only when this is the latest release.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL search_path = pg_catalog;
SELECT pg_advisory_xact_lock(hashtextextended('gugu:foundation-install:v1', 0));
DO $order$
BEGIN
    IF (SELECT max(version) FROM gugu_install.releases WHERE version <> 'foundation-v1')
        IS DISTINCT FROM '20261226184100_read_member_positions_once' THEN
        RAISE EXCEPTION 'Member position rollback requires its release and no later release';
    END IF;
END $order$;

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
        IF length(def) - length(replace(def, 'cm.joined_seq', '')) <> length('cm.joined_seq')
           OR length(def) - length(replace(def, replacement, '')) <> length(replacement) THEN
            RAISE EXCEPTION 'Unexpected member position source in %', f.fn;
        END IF;
        EXECUTE replace(replace(def, 'cm.joined_seq', original), replacement, f.source);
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

DROP VIEW chat_private.active_seat_positions;
DELETE FROM gugu_install.releases WHERE version = '20261226184100_read_member_positions_once';
COMMIT;
