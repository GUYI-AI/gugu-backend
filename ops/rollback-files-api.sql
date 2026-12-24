-- Rollback of 20261220250000_files_api.sql to the state a dev install had with 20261220220000_bot_api_devdb_fixes installed:
-- gugu_files gets back every privilege and policy it held there, generated from that database's live ACLs and policies
-- (each grant restated in its ACL's own position: the grantees after gugu_files are revoked and granted again, in order),
-- and the files_api functions and schema are dropped. chat.files_authorize and chat.files_replace_stage were not changed
-- by the release and are not touched here. Roll the file service back with it: a service that calls files_api.* fails
-- every open and store once the schema is gone (no row, no write), and the service before this release needs the table
-- grants and policies restored here.
BEGIN;
SET LOCAL lock_timeout = '5s';
SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('gugu:foundation-install:v1', 0));
-- Every relation whose ACL or policies change below, locked before the first change. A grant rewrites the relation's
-- pg_class row; a later CREATE POLICY then needs ACCESS EXCLUSIVE on it. Taken piecemeal, a VACUUM of chat.workspace_items
-- that waits for this transaction's pg_class row while holding its own lock deadlocked the rollback (40P01). Locked here,
-- before any row is written, a concurrent holder can only make it wait, and the 5 s lock_timeout refuses it (55P03).
LOCK TABLE chat.workspace_items, chat.chat_members, chat.active_members, chat_private.closed_direct_seats,
    identity.member_liveness IN ACCESS EXCLUSIVE MODE;
DO $order$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM gugu_install.releases WHERE version = '20261220250000_files_api')
       OR EXISTS (SELECT 1 FROM gugu_install.releases WHERE version <> 'foundation-v1' AND version > '20261220250000_files_api') THEN
        RAISE EXCEPTION '20261220250000_files_api rollback requires its release and no later release';
    END IF;
END $order$;

DROP FUNCTION files_api.open_grant(uuid,text,text,text);
DROP FUNCTION files_api.recheck_grants(uuid[],text[],text[],text[]);
DROP FUNCTION files_api.replace_stage(uuid,text,text,text,integer,jsonb,boolean,timestamp with time zone);
DROP FUNCTION files_api.load(uuid);
DROP FUNCTION files_api.stored_row(uuid);
DROP FUNCTION files_api.item_epoch(uuid);
DROP FUNCTION files_api.marked_items();
DROP FUNCTION files_api.existing_items(uuid[]);
DROP FUNCTION files_api.store(uuid,integer,bytea,text,bigint,text);
DROP FUNCTION files_api.compact_live(uuid,integer,bytea,text,bigint);
DROP FUNCTION files_api.compact_cold(uuid,integer,bytea);
DROP FUNCTION files_api.pin_state(uuid,integer,bytea,text,text,bigint);
DROP SCHEMA files_api;

-- column chat.workspace_items.epoch: gugu_files=UPDATE, authenticated=SELECT
REVOKE SELECT (epoch) ON TABLE chat.workspace_items FROM authenticated;
GRANT UPDATE (epoch) ON TABLE chat.workspace_items TO gugu_files;
GRANT SELECT (epoch) ON TABLE chat.workspace_items TO authenticated;

-- column chat.workspace_items.inline_text: gugu_files=UPDATE, authenticated=SELECT
REVOKE SELECT (inline_text) ON TABLE chat.workspace_items FROM authenticated;
GRANT UPDATE (inline_text) ON TABLE chat.workspace_items TO gugu_files;
GRANT SELECT (inline_text) ON TABLE chat.workspace_items TO authenticated;

-- column chat.workspace_items.size_bytes: gugu_files=UPDATE, authenticated=SELECT
REVOKE SELECT (size_bytes) ON TABLE chat.workspace_items FROM authenticated;
GRANT UPDATE (size_bytes) ON TABLE chat.workspace_items TO gugu_files;
GRANT SELECT (size_bytes) ON TABLE chat.workspace_items TO authenticated;

-- column chat.workspace_items.updated_by: gugu_files=UPDATE, authenticated=SELECT
REVOKE SELECT (updated_by) ON TABLE chat.workspace_items FROM authenticated;
GRANT UPDATE (updated_by) ON TABLE chat.workspace_items TO gugu_files;
GRANT SELECT (updated_by) ON TABLE chat.workspace_items TO authenticated;

-- column chat.workspace_items.ystate: gugu_files=UPDATE, authenticated=SELECT
REVOKE SELECT (ystate) ON TABLE chat.workspace_items FROM authenticated;
GRANT UPDATE (ystate) ON TABLE chat.workspace_items TO gugu_files;
GRANT SELECT (ystate) ON TABLE chat.workspace_items TO authenticated;

-- function chat.files_authorize(uuid,text,text): gugu_files=EXECUTE
GRANT EXECUTE ON FUNCTION chat.files_authorize(uuid,text,text) TO gugu_files;

-- function chat.files_authorize(uuid,text,text,text): gugu_files=EXECUTE
GRANT EXECUTE ON FUNCTION chat.files_authorize(uuid,text,text,text) TO gugu_files;

-- function chat.files_replace_stage(uuid,text,text,text,integer,jsonb,boolean,timestamp with time zone): gugu_files=EXECUTE
GRANT EXECUTE ON FUNCTION chat.files_replace_stage(uuid,text,text,text,integer,jsonb,boolean,timestamp with time zone) TO gugu_files;

-- function chat_private.is_direct_chat(text): authenticated=EXECUTE, service_role=EXECUTE, gugu_files=EXECUTE
GRANT EXECUTE ON FUNCTION chat_private.is_direct_chat(text) TO gugu_files;

-- function chat_private.member_seat_visible(text,text): authenticated=EXECUTE, service_role=EXECUTE, gugu_files=EXECUTE
GRANT EXECUTE ON FUNCTION chat_private.member_seat_visible(text,text) TO gugu_files;

-- function identity.user_is_live(text): service_role=EXECUTE, gugu_files=EXECUTE, authenticated=EXECUTE
REVOKE EXECUTE ON FUNCTION identity.user_is_live(text) FROM authenticated;
GRANT EXECUTE ON FUNCTION identity.user_is_live(text) TO gugu_files;
GRANT EXECUTE ON FUNCTION identity.user_is_live(text) TO authenticated;

-- schema chat: anon=USAGE, authenticated=USAGE, service_role=USAGE, gugu_files=USAGE
GRANT USAGE ON SCHEMA chat TO gugu_files;

-- schema chat_private: authenticated=USAGE, service_role=USAGE, gugu_files=USAGE
GRANT USAGE ON SCHEMA chat_private TO gugu_files;

-- table chat.active_members: service_role=INSERT+SELECT+UPDATE+DELETE, authenticated=SELECT, gugu_files=SELECT
GRANT SELECT ON TABLE chat.active_members TO gugu_files;

-- table chat.chat_members: authenticated=SELECT, service_role=INSERT+SELECT+UPDATE+DELETE, gugu_files=SELECT
GRANT SELECT ON TABLE chat.chat_members TO gugu_files;

-- table chat.workspace_items: service_role=INSERT+SELECT+UPDATE+DELETE, gugu_files=SELECT
GRANT SELECT ON TABLE chat.workspace_items TO gugu_files;

-- table chat_private.closed_direct_seats: authenticated=SELECT, service_role=SELECT, gugu_files=SELECT
GRANT SELECT ON TABLE chat_private.closed_direct_seats TO gugu_files;

-- table identity.member_liveness: authenticated=SELECT, service_role=SELECT, gugu_files=SELECT
GRANT SELECT ON TABLE identity.member_liveness TO gugu_files;

CREATE POLICY chat_members_files_select ON chat.chat_members AS PERMISSIVE FOR SELECT TO gugu_files USING (true);
CREATE POLICY workspace_items_files_select ON chat.workspace_items AS PERMISSIVE FOR SELECT TO gugu_files USING (true);
CREATE POLICY workspace_items_files_update ON chat.workspace_items AS PERMISSIVE FOR UPDATE TO gugu_files USING (true) WITH CHECK (true);
ALTER POLICY member_liveness_visible_member ON identity.member_liveness TO authenticated, service_role, gugu_files;

DELETE FROM gugu_install.releases WHERE version = '20261220250000_files_api';
NOTIFY pgrst, 'reload schema';
COMMIT;
