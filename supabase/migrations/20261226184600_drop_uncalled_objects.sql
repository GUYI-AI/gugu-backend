-- Drop what nothing calls: no released client, no other repository and nothing in the database. 19 functions, 7 tables
-- and 2 indexes. ops/rollback-drop-uncalled-objects.sql puts every one of them back.
--
-- account_revisions_push_presence_idx covers only event='presence_changed' rows. Presence has not been stored in
-- account_revisions since it became a broadcast, and no query asks for those rows, so nothing can use the index.
--
-- Dropping a table with a foreign key locks the table it points to, and dropping an index locks its table. All are busy,
-- so take the locks in one statement before the first change and give up before a deadlock check (1 s) runs: a
-- refused install changes nothing, and running the installer again goes on from here.
SET LOCAL lock_timeout = '500ms';
SET LOCAL search_path = pg_catalog;
LOCK TABLE identity.users, identity.gugu_devices, chat.chats, chat.workspace_items, chat.message_deliveries, chat.account_revisions IN ACCESS EXCLUSIVE MODE;

-- Nothing writes these five. Rows would be somebody's own, so stop rather than delete them.
DO $empty$
BEGIN
    IF EXISTS (SELECT FROM chat.catch_up_summaries)
       OR EXISTS (SELECT FROM chat.file_device_revisions_retired)
       OR EXISTS (SELECT FROM chat.legacy_attachment_adoptions)
       OR EXISTS (SELECT FROM chat.workspace_name_migrations)
       OR EXISTS (SELECT FROM identity.connection_legacy_functions) THEN
        RAISE EXCEPTION 'A table this release drops holds rows: chat.catch_up_summaries, chat.file_device_revisions_retired, chat.legacy_attachment_adoptions, chat.workspace_name_migrations, identity.connection_legacy_functions';
    END IF;
END $empty$;

-- The erasure function deletes from the throttle table. Edit the installed text: a second layer may have added to it.
DO $edit$
DECLARE
    fn constant regprocedure := 'identity.erase_account_references(text[])';
    def text;
    acl aclitem[];
    permission record;
    old_text constant text := E'    DELETE FROM chat.presence_wake_throttles WHERE viewer_user_id=ANY(p_ids);\n';
    new_text constant text := '';
BEGIN
    SELECT pg_get_functiondef(p.oid), coalesce(p.proacl, acldefault('f', p.proowner))
      INTO STRICT def, acl FROM pg_proc p WHERE p.oid = fn;
    IF length(def) - length(replace(def, old_text, '')) <> length(old_text) THEN
        RAISE EXCEPTION 'Unexpected presence wake cleanup in %', fn;
    END IF;
    EXECUTE replace(def, old_text, new_text);
    -- Replacing a function revokes these callers' EXECUTE grants. Restore only the grants it had.
    FOR permission IN SELECT grantee, bool_or(is_grantable) AS grantable
      FROM aclexplode(acl) WHERE privilege_type = 'EXECUTE'
        AND grantee IN (0, 'anon'::regrole::oid, 'authenticated'::regrole::oid) GROUP BY grantee LOOP
        EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO %s%s', fn,
            CASE WHEN permission.grantee = 0 THEN 'PUBLIC' ELSE quote_ident(pg_get_userbyid(permission.grantee)) END,
            CASE WHEN permission.grantable THEN ' WITH GRANT OPTION' ELSE '' END);
    END LOOP;
END $edit$;

DROP FUNCTION chat.agent_channel_name(text);
DROP FUNCTION chat.append_user_revision(text,text,jsonb,boolean);
DROP FUNCTION chat.claim_presence_wake(text);
DROP FUNCTION chat.current_user_group_role(text);
DROP FUNCTION chat.gugu_can_send_as(text,text,text);
DROP FUNCTION chat.gugu_mark_message_delivered(text,text,text);
DROP FUNCTION chat.is_group_creator(text);
DROP FUNCTION chat.message_reply_preview(text);
DROP FUNCTION chat.skip_listen_state_for_member_join_notice();
DROP FUNCTION chat.thread_handoff_deliver(text,text,text,text,text);
DROP FUNCTION chat.thread_summaries(text);
DROP FUNCTION chat.touch_message(text);
DROP FUNCTION chat.workspace_set_metadata(uuid,text,jsonb);
DROP FUNCTION identity.agent_presence_viewer_ids(text);
DROP FUNCTION identity.delete_my_sticker(uuid);
DROP FUNCTION identity.ensure_cloud_device();
DROP FUNCTION identity.list_my_stickers();
DROP FUNCTION identity.save_my_sticker(uuid,text,text,text,text,text);
DROP FUNCTION identity.upsert_agent_session(text,text,text);

DROP INDEX chat.idx_message_deliveries_message;
DROP INDEX chat.account_revisions_push_presence_idx;

DROP TABLE chat.catch_up_summaries;
DROP TABLE chat.file_device_revisions_retired;
DROP TABLE chat.legacy_attachment_adoptions;
DROP TABLE chat.workspace_name_migrations;
DROP TABLE identity.connection_legacy_functions;
DROP TABLE chat.presence_wake_throttles;
DROP TABLE public.preset_teams;
