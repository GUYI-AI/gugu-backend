-- Rollback of 20261219130000_attachment_reply_inherits_recipients.sql: the file writers turn "no recipients given" into
-- '{}' again and a replay compares recipients as given. Each patch is reversed on the live definition and must match as
-- often as it did; a function another release changed since is refused before anything changes. Messages written
-- meanwhile keep the recipients they inherited (they were delivered to them).
BEGIN;
SET LOCAL lock_timeout = '5s';
SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('gugu:foundation-install:v1', 0));
DO $order$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM gugu_install.releases WHERE version = '20261219130000_attachment_reply_inherits_recipients')
       OR EXISTS (SELECT 1 FROM gugu_install.releases WHERE version <> 'foundation-v1' AND version > '20261219130000_attachment_reply_inherits_recipients') THEN
        RAISE EXCEPTION '20261219130000_attachment_reply_inherits_recipients rollback requires its release and no later release';
    END IF;
END $order$;

CREATE FUNCTION pg_temp.recipients_patch(p_definition text, p_from text, p_to text, p_count integer) RETURNS text
LANGUAGE plpgsql AS $$
BEGIN
    IF array_length(string_to_array(p_definition, p_from), 1) - 1 <> p_count THEN
        RAISE EXCEPTION 'Unexpected definition; refusing a partial upgrade: %', left(p_from, 80);
    END IF;
    RETURN replace(p_definition, p_from, p_to);
END $$;

-- Replacing a function also invokes the installed API-close DDL guard: restore exactly its predecessor's EXECUTE grants.
CREATE FUNCTION pg_temp.recipients_replace(p_fn regprocedure, p_definition text) RETURNS void
LANGUAGE plpgsql AS $$
DECLARE acl aclitem[]; permission record;
BEGIN
    SELECT COALESCE(p.proacl, acldefault('f', p.proowner)) INTO acl FROM pg_proc p WHERE p.oid = p_fn;
    EXECUTE p_definition;
    FOR permission IN SELECT grantee, bool_or(is_grantable) AS grantable
      FROM aclexplode(acl) WHERE privilege_type = 'EXECUTE' GROUP BY grantee LOOP
        EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO %s%s', p_fn,
          CASE WHEN permission.grantee = 0 THEN 'PUBLIC' ELSE quote_ident(pg_get_userbyid(permission.grantee)) END,
          CASE WHEN permission.grantable THEN ' WITH GRANT OPTION' ELSE '' END);
    END LOOP;
END $$;

DO $recipients$
DECLARE
    commit_fn constant regprocedure := 'chat.attachment_commit(text,text,text,text,text,text[],text,text,boolean,boolean,text,text,uuid,integer,uuid,integer,jsonb,timestamp with time zone,boolean,boolean)';
    share_fn constant regprocedure := 'chat.attachment_share(uuid,text,text,text,text[],text,text,boolean,text,text,text,boolean,uuid,integer,boolean)';
    send_fn constant regprocedure := 'chat.attachment_send(jsonb,jsonb)';
    publish_fn constant regprocedure := 'chat.file_device_publish(uuid,text,text,text,text,bigint,text,text,integer,uuid,jsonb,text,integer,integer,timestamp with time zone,text,text)';
    reshare_fn constant regprocedure := 'chat.sticker_reshare_as(text,text,text,text,text[],text)';
    idempotent_fn constant regprocedure := 'chat.send_message_idempotent(text,text,text,text[],text,text,text,text,boolean,boolean,text,uuid,integer,text,uuid,boolean)';
BEGIN
    PERFORM pg_temp.recipients_replace(commit_fn, pg_temp.recipients_patch(pg_get_functiondef(commit_fn),
        'p_sender_user_id, p_to_user_ids, v_placed.envelope',
        'p_sender_user_id, COALESCE(p_to_user_ids, ''{}''), v_placed.envelope', 1));
    PERFORM pg_temp.recipients_replace(share_fn, pg_temp.recipients_patch(pg_get_functiondef(share_fn),
        'p_sender_user_id, p_to_user_ids, v_placed.envelope',
        'p_sender_user_id, COALESCE(p_to_user_ids, ''{}''), v_placed.envelope', 1));
    -- commit, forward and share; attachment_forward still reads NULL as '{}' itself (a forward is no reply).
    PERFORM pg_temp.recipients_replace(send_fn, pg_temp.recipients_patch(pg_get_functiondef(send_fn),
        'p_to_user_ids => CASE WHEN pg_catalog.jsonb_typeof(v_file->''p_to_user_ids'') <> ''null''
                    THEN ARRAY(SELECT pg_catalog.jsonb_array_elements_text(v_file->''p_to_user_ids'')) END,',
        'p_to_user_ids => ARRAY(SELECT pg_catalog.jsonb_array_elements_text(COALESCE(v_file->''p_to_user_ids'', ''[]''::jsonb))),', 3));
    PERFORM pg_temp.recipients_replace(publish_fn, pg_temp.recipients_patch(pg_get_functiondef(publish_fn),
        'CASE WHEN jsonb_typeof(p_message->''to_user_ids'')<>''null'' THEN ARRAY(SELECT jsonb_array_elements_text(p_message->''to_user_ids'')) END,',
        'ARRAY(SELECT jsonb_array_elements_text(COALESCE(p_message->''to_user_ids'',''[]''::jsonb))),', 1));
    PERFORM pg_temp.recipients_replace(reshare_fn, pg_temp.recipients_patch(pg_temp.recipients_patch(pg_get_functiondef(reshare_fn),
        'OR (p_to_user_ids IS NOT NULL AND prior.to_user_ids IS DISTINCT FROM p_to_user_ids) THEN',
        'OR prior.to_user_ids IS DISTINCT FROM COALESCE(p_to_user_ids, ''{}''::text[]) THEN', 1),
        'p_to_user_ids => p_to_user_ids,',
        'p_to_user_ids => COALESCE(p_to_user_ids, ''{}''::text[]),', 1));
    PERFORM pg_temp.recipients_replace(idempotent_fn, pg_temp.recipients_patch(pg_get_functiondef(idempotent_fn),
        'OR (p_to_user_ids IS NOT NULL AND sent.to_user_ids IS DISTINCT FROM p_to_user_ids)',
        'OR sent.to_user_ids IS DISTINCT FROM p_to_user_ids', 1));
END $recipients$;
DROP FUNCTION pg_temp.recipients_replace(regprocedure, text);
DROP FUNCTION pg_temp.recipients_patch(text, text, text, integer);
DELETE FROM gugu_install.releases WHERE version = '20261219130000_attachment_reply_inherits_recipients';
NOTIFY pgrst, 'reload schema';
COMMIT;
