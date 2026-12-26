-- The retired personal assistant is handed no unread messages, so its owner's computer has nothing to start it for. Its
-- sends are already refused (chat.set_agent_sent_marker); both read the one list, chat_private.retired_agent_senders.
-- The condition is on the reading side: messages stored before this release would otherwise still wake it.
-- Messages to it stay unread, as they did while the client refused to start it. No row is written.
-- Each installed body is patched in place: its before-text must occur exactly once.
-- Rollback: ops/rollback-retired-assistant-inbox-is-empty.sql
SET LOCAL lock_timeout = '5s';

DO $patch$
DECLARE
    change record; fn regprocedure; definition text; original_acl aclitem[]; permission record;
BEGIN
    FOR change IN SELECT * FROM (VALUES
        ('identity.agents_with_inbox(text[])',
$old$     AND u.session_archived_at IS NULL
$old$,
$new$     AND u.session_archived_at IS NULL
     AND NOT EXISTS (SELECT 1 FROM chat_private.retired_agent_senders retired WHERE retired.agent_user_id = u.id)
$new$),
        ('identity.pull_agent_inbox_v2(text,text,bigint,integer,jsonb,bigint,boolean)',
$old$     IF EXISTS (SELECT 1 FROM identity.users u WHERE u.id = p_agent_user_id AND u.session_archived_at IS NOT NULL) THEN RETURN; END IF;
$old$,
$new$     IF EXISTS (SELECT 1 FROM identity.users u WHERE u.id = p_agent_user_id AND u.session_archived_at IS NOT NULL) THEN RETURN; END IF;
     IF EXISTS (SELECT 1 FROM chat_private.retired_agent_senders retired WHERE retired.agent_user_id = p_agent_user_id) THEN RETURN; END IF;
$new$)
    ) AS edits(signature, before_text, after_text) LOOP
        fn := change.signature::regprocedure;
        definition := pg_catalog.pg_get_functiondef(fn);
        IF pg_catalog.array_length(pg_catalog.string_to_array(definition, change.before_text), 1) <> 2 THEN
            RAISE EXCEPTION 'retired_assistant_inbox_is_empty: unexpected definition of %', fn;
        END IF;
        SELECT COALESCE(p.proacl, pg_catalog.acldefault('f', p.proowner)) INTO original_acl FROM pg_catalog.pg_proc p WHERE p.oid = fn;
        EXECUTE pg_catalog.replace(definition, change.before_text, change.after_text);
        -- The foundation's DDL trigger closes CREATE OR REPLACE functions too: restore exactly the predecessor's grants.
        FOR permission IN SELECT a.grantee, bool_or(a.is_grantable) AS grantable
          FROM pg_catalog.aclexplode(original_acl) a WHERE a.privilege_type = 'EXECUTE' GROUP BY a.grantee LOOP
            EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION %s TO %s%s', fn,
              CASE WHEN permission.grantee = 0 THEN 'PUBLIC' ELSE pg_catalog.quote_ident(pg_catalog.pg_get_userbyid(permission.grantee)) END,
              CASE WHEN permission.grantable THEN ' WITH GRANT OPTION' ELSE '' END);
        END LOOP;
    END LOOP;
END $patch$;
