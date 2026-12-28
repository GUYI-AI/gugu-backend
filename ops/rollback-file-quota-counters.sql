-- Rollback of 20261226182600_file_quota_counters.sql: the functions take the installation-wide quota lock again and
-- admission sums the storage ledger. Their definitions and grants are put back as the release found them; the charge
-- tables are derived from the storage and reference rows, which are not touched, so nothing is lost.
BEGIN;
SET LOCAL lock_timeout = '5s';
SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('gugu:foundation-install:v1', 0));
DO $order$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM gugu_install.releases WHERE version = '20261226182600_file_quota_counters')
       OR EXISTS (SELECT 1 FROM gugu_install.releases WHERE version <> 'foundation-v1' AND version > '20261226182600_file_quota_counters') THEN
        RAISE EXCEPTION '20261226182600_file_quota_counters rollback requires its release and no later release';
    END IF;
END $order$;

DO $restore$
DECLARE saved record; permission record; fn regprocedure;
BEGIN
    FOR saved IN SELECT * FROM chat_private.file_quota_predecessor LOOP
        EXECUTE saved.definition;
        fn := saved.identity::regprocedure;
        FOR permission IN SELECT grantee, bool_or(is_grantable) AS grantable
          FROM aclexplode(saved.acl) WHERE privilege_type = 'EXECUTE' GROUP BY grantee LOOP
            EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO %s%s', fn,
              CASE WHEN permission.grantee = 0 THEN 'PUBLIC' ELSE quote_ident(pg_get_userbyid(permission.grantee)) END,
              CASE WHEN permission.grantable THEN ' WITH GRANT OPTION' ELSE '' END);
        END LOOP;
    END LOOP;
END $restore$;

CREATE OR REPLACE FUNCTION chat.lock_blob_lines(p_blob uuid) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO '' AS $$
BEGIN
    PERFORM chat.lock_lines(ARRAY(SELECT ms.chat_id FROM chat.messages ms WHERE ms.file_blob_id=p_blob
        UNION SELECT ms.chat_id FROM chat.workspace_items w JOIN chat.messages ms ON ms.file_item_id=w.id WHERE w.blob_id=p_blob));
END $$;

-- The trigger functions take their triggers with them.
DROP FUNCTION chat.file_storage_charged() CASCADE;
DROP FUNCTION chat.file_reference_charged() CASCADE;
DROP FUNCTION chat.file_tree_lock(text);
DROP FUNCTION chat.file_send_lock(jsonb);
DROP FUNCTION chat.file_settle_lock(text, text, text, text);
DROP FUNCTION chat.file_quota_lock(text, text);
DROP FUNCTION chat.file_content_try(uuid, text);
DROP FUNCTION chat.file_content_lock(text[], uuid[], text[], text[], text[], text[], text[]);
DROP FUNCTION chat.file_content_owners(text[], uuid[], text[], text[], text[], text[], text[]);
DROP FUNCTION chat.file_storage_charge(uuid[]);
DROP FUNCTION chat.file_storage_wanted(uuid[]);
DROP TABLE chat.file_storage_usage, chat.file_storage_charges;
DROP TABLE chat_private.file_quota_predecessor;

DELETE FROM gugu_install.releases WHERE version = '20261226182600_file_quota_counters';
NOTIFY pgrst, 'reload schema';
COMMIT;
