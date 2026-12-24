-- The collaborative document service (services/files) reads and writes only through named functions: the schema
-- files_api holds one function per statement the service runs (12), SECURITY DEFINER, owned by postgres,
-- search_path pinned, EXECUTE for gugu_files only. gugu_files keeps USAGE on files_api and EXECUTE on those functions
-- and nothing else on any community object: its table SELECT, column UPDATE, RLS policies, schema USAGE (chat,
-- chat_private) and EXECUTE on chat / identity / chat_private functions are taken back. A hosted deployment runs the
-- same service under a role of its own by granting it USAGE on files_api and EXECUTE on these functions; nothing else.
--   · Who may open a file is decided once, by chat.files_authorize (the 4-argument form, behind the installation's
--     file-session policy): files_api.open_grant and files_api.recheck_grants call it. Its body is unchanged.
--   · A whole-text replacement is staged by chat.files_replace_stage, unchanged: files_api.replace_stage calls it, so
--     the rule (authorization, quota lock, receipt, the updated_at lock, the 30 s preparation) has one body, the
--     community's, which other community code (the replacement deadline trigger, the upload receipt) is written against.
--   · The other ten are the service's former inline statements, same conditions and same rows back. pin_state is one
--     function for the service's two pin UPDATEs (p_projected NULL keeps the text). stored_row returns updated_at as
--     to_json(updated_at)#>>'{}' (to the microsecond), the format the service compares writers' stamps with.
-- The files_* NOTIFY triggers and channels are unchanged: they run as the writer, and LISTEN needs no privilege.
-- gugu_files stays NOLOGIN, with its connection limit and timeouts.
-- Rollback: ops/rollback-files-api.sql.
SET LOCAL lock_timeout = '5s';

DO $prerequisites$
BEGIN
    IF to_regprocedure('chat.files_authorize(uuid,text,text,text)') IS NULL
       OR to_regprocedure('chat.files_replace_stage(uuid,text,text,text,integer,jsonb,boolean,timestamp with time zone)') IS NULL
       OR NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'gugu_files') THEN
        RAISE EXCEPTION 'Missing prerequisites for files_api';
    END IF;
END $prerequisites$;

CREATE SCHEMA files_api;
ALTER SCHEMA files_api OWNER TO postgres;
REVOKE ALL ON SCHEMA files_api FROM PUBLIC;

-- ── Grants: who may open a document, as which actor (chat.files_authorize decides) ─────────────────────────────────
-- auth.mjs authorizeItem: the grant plus the file's read-only flag.
CREATE FUNCTION files_api.open_grant(p_item uuid, p_user text, p_as text, p_session text)
 RETURNS TABLE(chat_id text, epoch integer, content_type text, kind text, actor_id text, actor_name text, team_session_required boolean, read_only boolean)
 LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO ''
AS $function$
    SELECT f.*, w.read_only FROM chat.files_authorize(p_item, p_user, p_as, p_session) f JOIN chat.workspace_items w ON w.id = p_item
$function$;

-- files.mjs recheckAll: current grants for every open connection, in one batch.
CREATE FUNCTION files_api.recheck_grants(p_items uuid[], p_users text[], p_actors text[], p_sessions text[])
 RETURNS TABLE(item_id text, user_id text, actor_id text, session_id text, chat_id text)
 LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO ''
AS $function$
    SELECT p.item_id::text, p.user_id, p.actor_id, p.session_id, g.chat_id
      FROM unnest(p_items, p_users, p_actors, p_sessions) AS p(item_id, user_id, actor_id, session_id)
      CROSS JOIN LATERAL chat.files_authorize(p.item_id, p.user_id, p.actor_id, p.session_id) g
$function$;

-- replacement.mjs: one-use replacement preparation on an upload receipt (chat.files_replace_stage decides).
CREATE FUNCTION files_api.replace_stage(p_item uuid, p_user text, p_actor text, p_key text, p_expected integer, p_prepared jsonb DEFAULT NULL::jsonb, p_finish boolean DEFAULT false, p_expected_at timestamp with time zone DEFAULT NULL::timestamp with time zone)
 RETURNS jsonb
 LANGUAGE sql SECURITY DEFINER SET search_path TO ''
AS $function$
    SELECT chat.files_replace_stage(p_item, p_user, p_actor, p_key, p_expected, p_prepared, p_finish, p_expected_at)
$function$;

-- ── Reads ───────────────────────────────────────────────────────────────────────────────────────────────────────────
-- files.mjs pinFromText / afterUnloadDocument: the row a document opens or compacts from.
CREATE FUNCTION files_api.load(p_item uuid)
 RETURNS TABLE(chat_id text, ystate bytea, inline_text text, content_type text, kind text, epoch integer)
 LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO ''
AS $function$
    SELECT w.chat_id, w.ystate, w.inline_text, w.content_type, w.kind, w.epoch FROM chat.workspace_items w WHERE w.id = p_item
$function$;

-- files.mjs storedRow: stored text and when it last changed (updated_at to the microsecond).
CREATE FUNCTION files_api.stored_row(p_item uuid)
 RETURNS TABLE(inline_text text, updated_at text)
 LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO ''
AS $function$
    SELECT w.inline_text, to_json(w.updated_at)#>>'{}' FROM chat.workspace_items w WHERE w.id = p_item
$function$;

-- files.mjs store-lost check: the current generation, no row when the file is gone.
CREATE FUNCTION files_api.item_epoch(p_item uuid)
 RETURNS TABLE(epoch integer)
 LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO ''
AS $function$
    SELECT w.epoch FROM chat.workspace_items w WHERE w.id = p_item
$function$;

-- files.mjs recheckAll: documents still carrying a collaborative-text mark.
CREATE FUNCTION files_api.marked_items()
 RETURNS TABLE(id text)
 LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO ''
AS $function$
    SELECT w.id::text FROM chat.workspace_items w WHERE w.kind = 'document' AND w.ystate IS NULL AND w.inline_text LIKE '%"$text"%'
$function$;

-- files.mjs recheckAll: which of the open items still exist.
CREATE FUNCTION files_api.existing_items(p_items uuid[])
 RETURNS TABLE(id text)
 LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO ''
AS $function$
    SELECT w.id::text FROM chat.workspace_items w WHERE w.id = ANY(p_items)
$function$;

-- ── Writes (each only into the generation it was made in) ──────────────────────────────────────────────────────────
-- files.mjs writePending: the debounced store. Rows written: 0 or 1.
CREATE FUNCTION files_api.store(p_item uuid, p_epoch integer, p_state bytea, p_text text, p_bytes bigint, p_updated_by text)
 RETURNS integer
 LANGUAGE plpgsql SECURITY DEFINER SET search_path TO ''
AS $function$
DECLARE n integer;
BEGIN
    UPDATE chat.workspace_items SET ystate = p_state, inline_text = p_text, size_bytes = p_bytes, updated_by = p_updated_by
     WHERE id = p_item AND epoch = p_epoch;
    GET DIAGNOSTICS n = ROW_COUNT;
    RETURN n;
END $function$;

-- files.mjs persistCompacted (F71): the rebuilt state as the next generation; no row when the epoch moved.
CREATE FUNCTION files_api.compact_live(p_item uuid, p_epoch integer, p_state bytea, p_text text, p_bytes bigint)
 RETURNS TABLE(epoch integer)
 LANGUAGE sql SECURITY DEFINER SET search_path TO ''
AS $function$
    UPDATE chat.workspace_items w SET ystate = p_state, inline_text = p_text, size_bytes = p_bytes, epoch = w.epoch + 1
     WHERE w.id = p_item AND w.epoch = p_epoch RETURNING w.epoch
$function$;

-- files.mjs afterUnloadDocument: cold compaction into the next generation. Rows written: 0 or 1.
CREATE FUNCTION files_api.compact_cold(p_item uuid, p_epoch integer, p_state bytea)
 RETURNS integer
 LANGUAGE plpgsql SECURITY DEFINER SET search_path TO ''
AS $function$
DECLARE n integer;
BEGIN
    UPDATE chat.workspace_items SET ystate = p_state, epoch = epoch + 1 WHERE id = p_item AND epoch = p_epoch;
    GET DIAGNOSTICS n = ROW_COUNT;
    RETURN n;
END $function$;

-- files.mjs pinFromText: pin a state built from the text, only if nobody pinned one and the text is unchanged.
-- p_projected NULL keeps the text; otherwise the marked text is replaced by its projection. Rows written: 0 or 1.
CREATE FUNCTION files_api.pin_state(p_item uuid, p_epoch integer, p_state bytea, p_read_text text, p_projected text, p_bytes bigint)
 RETURNS integer
 LANGUAGE plpgsql SECURITY DEFINER SET search_path TO ''
AS $function$
DECLARE n integer;
BEGIN
    IF p_projected IS NULL THEN
        UPDATE chat.workspace_items SET ystate = p_state
         WHERE id = p_item AND epoch = p_epoch AND ystate IS NULL AND inline_text IS NOT DISTINCT FROM p_read_text;
    ELSE
        UPDATE chat.workspace_items SET ystate = p_state, inline_text = p_projected, size_bytes = p_bytes
         WHERE id = p_item AND epoch = p_epoch AND ystate IS NULL AND inline_text IS NOT DISTINCT FROM p_read_text;
    END IF;
    GET DIAGNOSTICS n = ROW_COUNT;
    RETURN n;
END $function$;

-- ── Privileges: postgres owns every function; gugu_files may execute them and nothing else ─────────────────────────
DO $grants$
DECLARE f regprocedure;
BEGIN
    FOR f IN SELECT p.oid::regprocedure FROM pg_proc p WHERE p.pronamespace = 'files_api'::regnamespace LOOP
        EXECUTE format('ALTER FUNCTION %s OWNER TO postgres', f);
        EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC, anon, authenticated, service_role', f);
    END LOOP;
END $grants$;
GRANT USAGE ON SCHEMA files_api TO gugu_files;
GRANT EXECUTE ON FUNCTION
    files_api.open_grant(uuid,text,text,text),
    files_api.recheck_grants(uuid[],text[],text[],text[]),
    files_api.replace_stage(uuid,text,text,text,integer,jsonb,boolean,timestamp with time zone),
    files_api.load(uuid),
    files_api.stored_row(uuid),
    files_api.item_epoch(uuid),
    files_api.marked_items(),
    files_api.existing_items(uuid[]),
    files_api.store(uuid,integer,bytea,text,bigint,text),
    files_api.compact_live(uuid,integer,bytea,text,bigint),
    files_api.compact_cold(uuid,integer,bytea),
    files_api.pin_state(uuid,integer,bytea,text,text,bigint)
  TO gugu_files;

-- What gugu_files held for the inline statements and the invoker reads under them, taken back.
DROP POLICY workspace_items_files_select ON chat.workspace_items;
DROP POLICY workspace_items_files_update ON chat.workspace_items;
DROP POLICY chat_members_files_select ON chat.chat_members;
ALTER POLICY member_liveness_visible_member ON identity.member_liveness TO authenticated, service_role;
REVOKE ALL ON TABLE chat.workspace_items, chat.chat_members, chat.active_members, identity.member_liveness,
    chat_private.closed_direct_seats FROM gugu_files;
REVOKE UPDATE (ystate, inline_text, size_bytes, epoch, updated_by) ON TABLE chat.workspace_items FROM gugu_files;
REVOKE ALL ON FUNCTION
    chat.files_authorize(uuid,text,text),
    chat.files_authorize(uuid,text,text,text),
    chat.files_replace_stage(uuid,text,text,text,integer,jsonb,boolean,timestamp with time zone),
    identity.user_is_live(text),
    chat_private.is_direct_chat(text),
    chat_private.member_seat_visible(text,text)
  FROM gugu_files;
REVOKE ALL ON SCHEMA chat, chat_private FROM gugu_files;

-- Nothing else may be left: any privilege gugu_files still holds outside files_api fails the release, and so does any
-- default privilege naming it (a later object would bring access back on creation).
DO $narrow$
DECLARE r text;
BEGIN
    SELECT string_agg(x, ', ') INTO r FROM (
        SELECT 'schema ' || n.nspname AS x FROM pg_namespace n, aclexplode(n.nspacl) a
         WHERE a.grantee = 'gugu_files'::regrole AND n.nspname <> 'files_api'
        UNION ALL SELECT CASE WHEN c.relkind = 'S' THEN 'sequence ' ELSE 'table ' END || c.oid::regclass
          FROM pg_class c, aclexplode(c.relacl) a WHERE a.grantee = 'gugu_files'::regrole
        UNION ALL SELECT 'column ' || c.oid::regclass || '.' || t.attname FROM pg_attribute t JOIN pg_class c ON c.oid = t.attrelid,
                         aclexplode(t.attacl) a WHERE a.grantee = 'gugu_files'::regrole
        UNION ALL SELECT 'function ' || p.oid::regprocedure FROM pg_proc p, aclexplode(p.proacl) a
         WHERE a.grantee = 'gugu_files'::regrole AND p.pronamespace <> 'files_api'::regnamespace
        UNION ALL SELECT 'policy ' || polrelid::regclass || '.' || polname FROM pg_policy WHERE 'gugu_files'::regrole = ANY(polroles)
        UNION ALL SELECT 'default privileges on ' || d.defaclobjtype::text || ' for ' || pg_get_userbyid(d.defaclrole)
                         || COALESCE(' in ' || NULLIF(d.defaclnamespace, 0)::regnamespace::text, '')
          FROM pg_default_acl d, aclexplode(d.defaclacl) a WHERE a.grantee = 'gugu_files'::regrole
    ) s;
    IF r IS NOT NULL THEN RAISE EXCEPTION 'gugu_files still holds: %', r; END IF;
END $narrow$;
