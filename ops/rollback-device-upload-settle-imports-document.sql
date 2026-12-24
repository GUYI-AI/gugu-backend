-- Rollback of 20261222060000_device_upload_settle_imports_document.sql: restore chat.file_device_upload_settle as it was installed before it, with its grants.
BEGIN;
SET LOCAL lock_timeout = '5s';
SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('gugu:foundation-install:v1', 0));
DO $order$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM gugu_install.releases WHERE version = '20261222060000_device_upload_settle_imports_document')
       OR EXISTS (SELECT 1 FROM gugu_install.releases WHERE version <> 'foundation-v1' AND version > '20261222060000_device_upload_settle_imports_document') THEN
        RAISE EXCEPTION '20261222060000_device_upload_settle_imports_document rollback requires its release and no later release';
    END IF;
END $order$;

DO $rollback$
DECLARE saved record; permission record;
BEGIN
    SELECT * INTO STRICT saved FROM chat_private.device_upload_settle_predecessor;
    EXECUTE saved.definition;
    EXECUTE 'REVOKE ALL ON FUNCTION chat.file_device_upload_settle(uuid,text) FROM PUBLIC, anon, authenticated, service_role';
    FOR permission IN SELECT grantee, bool_or(is_grantable) AS grantable
        FROM aclexplode(saved.acl) WHERE privilege_type = 'EXECUTE' GROUP BY grantee LOOP
        EXECUTE format('GRANT EXECUTE ON FUNCTION chat.file_device_upload_settle(uuid,text) TO %s%s',
            CASE WHEN permission.grantee = 0 THEN 'PUBLIC' ELSE quote_ident(pg_get_userbyid(permission.grantee)) END,
            CASE WHEN permission.grantable THEN ' WITH GRANT OPTION' ELSE '' END);
    END LOOP;
END $rollback$;
DROP TABLE chat_private.device_upload_settle_predecessor;
DELETE FROM gugu_install.releases WHERE version = '20261222060000_device_upload_settle_imports_document';
COMMIT;
