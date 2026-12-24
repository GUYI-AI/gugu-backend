-- A file reply to your own message goes where that message went, as a text reply does.
--
-- chat.inherit_own_reply_recipients (20261205210000, 20261208173000) fills a reply's recipients only when to_user_ids is
-- NULL ("not given"); '{}' is "no one". The file writers turned "not given" into '{}' on the way in, so a reply with a
-- picture to your own @-message called nobody while the same reply as text called whom the message called. Here the file
-- writers pass NULL through as the text writer does:
--   chat.attachment_commit, chat.attachment_share: no COALESCE(p_to_user_ids, '{}');
--   chat.attachment_send: a file with no p_to_user_ids list (absent or JSON null) passes NULL;
--   chat.file_device_publish: a message with no to_user_ids list passes NULL;
--   chat.sticker_reshare_as: NULL passes through to attachment_share.
-- An explicit list, empty included, is unchanged.
--
-- And a replay of a send that gave no recipients is the same send whatever the database resolved them to
-- (chat.send_message_idempotent, chat.sticker_reshare_as): the first write stored the inherited list, the replay still
-- says NULL. Before, a text reply that inherited and was then replayed (a lost response) failed as an idempotency
-- conflict.
--
-- Each function is patched from its live definition, so nothing else in it can drift; each patch must match exactly as
-- often as expected. Grants are restored as they were.
-- Rollback: ops/rollback-attachment-reply-inherits-recipients.sql.
SET LOCAL lock_timeout = '5s';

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
        'p_sender_user_id, COALESCE(p_to_user_ids, ''{}''), v_placed.envelope',
        'p_sender_user_id, p_to_user_ids, v_placed.envelope', 1));
    PERFORM pg_temp.recipients_replace(share_fn, pg_temp.recipients_patch(pg_get_functiondef(share_fn),
        'p_sender_user_id, COALESCE(p_to_user_ids, ''{}''), v_placed.envelope',
        'p_sender_user_id, p_to_user_ids, v_placed.envelope', 1));
    -- commit, forward and share; attachment_forward still reads NULL as '{}' itself (a forward is no reply).
    PERFORM pg_temp.recipients_replace(send_fn, pg_temp.recipients_patch(pg_get_functiondef(send_fn),
        'p_to_user_ids => ARRAY(SELECT pg_catalog.jsonb_array_elements_text(COALESCE(v_file->''p_to_user_ids'', ''[]''::jsonb))),',
        'p_to_user_ids => CASE WHEN pg_catalog.jsonb_typeof(v_file->''p_to_user_ids'') <> ''null''
                    THEN ARRAY(SELECT pg_catalog.jsonb_array_elements_text(v_file->''p_to_user_ids'')) END,', 3));
    PERFORM pg_temp.recipients_replace(publish_fn, pg_temp.recipients_patch(pg_get_functiondef(publish_fn),
        'ARRAY(SELECT jsonb_array_elements_text(COALESCE(p_message->''to_user_ids'',''[]''::jsonb))),',
        'CASE WHEN jsonb_typeof(p_message->''to_user_ids'')<>''null'' THEN ARRAY(SELECT jsonb_array_elements_text(p_message->''to_user_ids'')) END,', 1));
    PERFORM pg_temp.recipients_replace(reshare_fn, pg_temp.recipients_patch(pg_temp.recipients_patch(pg_get_functiondef(reshare_fn),
        'OR prior.to_user_ids IS DISTINCT FROM COALESCE(p_to_user_ids, ''{}''::text[]) THEN',
        'OR (p_to_user_ids IS NOT NULL AND prior.to_user_ids IS DISTINCT FROM p_to_user_ids) THEN', 1),
        'p_to_user_ids => COALESCE(p_to_user_ids, ''{}''::text[]),',
        'p_to_user_ids => p_to_user_ids,', 1));
    PERFORM pg_temp.recipients_replace(idempotent_fn, pg_temp.recipients_patch(pg_get_functiondef(idempotent_fn),
        'OR sent.to_user_ids IS DISTINCT FROM p_to_user_ids',
        'OR (p_to_user_ids IS NOT NULL AND sent.to_user_ids IS DISTINCT FROM p_to_user_ids)', 1));
END $recipients$;
DROP FUNCTION pg_temp.recipients_replace(regprocedure, text);
DROP FUNCTION pg_temp.recipients_patch(text, text, text, integer);

NOTIFY pgrst, 'reload schema';
