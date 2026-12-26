-- Reverses 20261226050000_retired_assistant_inbox_is_empty. Client versions that no longer ask whether an agent is the
-- retired assistant start it again for its unread messages once this is reversed; its sends stay refused.
BEGIN;
SET LOCAL lock_timeout = '5s';
SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('gugu:foundation-install:v1', 0));
DO $order$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM gugu_install.releases WHERE version = '20261226050000_retired_assistant_inbox_is_empty')
       OR EXISTS (SELECT 1 FROM gugu_install.releases WHERE version <> 'foundation-v1' AND version > '20261226050000_retired_assistant_inbox_is_empty') THEN
        RAISE EXCEPTION '20261226050000_retired_assistant_inbox_is_empty rollback requires its release and no later release';
    END IF;
END $order$;

DO $patch$
DECLARE
    change record; fn regprocedure; definition text; original_acl aclitem[]; permission record;
BEGIN
    FOR change IN SELECT * FROM (VALUES
        ('identity.agents_with_inbox(text[])',
$old$     AND u.session_archived_at IS NULL
     AND NOT EXISTS (SELECT 1 FROM chat_private.retired_agent_senders retired WHERE retired.agent_user_id = u.id)
$old$,
$new$     AND u.session_archived_at IS NULL
$new$),
        ('identity.pull_agent_inbox_v2(text,text,bigint,integer,jsonb,bigint,boolean)',
$old$     IF EXISTS (SELECT 1 FROM identity.users u WHERE u.id = p_agent_user_id AND u.session_archived_at IS NOT NULL) THEN RETURN; END IF;
     IF EXISTS (SELECT 1 FROM chat_private.retired_agent_senders retired WHERE retired.agent_user_id = p_agent_user_id) THEN RETURN; END IF;
$old$,
$new$     IF EXISTS (SELECT 1 FROM identity.users u WHERE u.id = p_agent_user_id AND u.session_archived_at IS NOT NULL) THEN RETURN; END IF;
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

DELETE FROM gugu_install.releases WHERE version = '20261226050000_retired_assistant_inbox_is_empty';
COMMIT;
