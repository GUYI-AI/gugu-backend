-- Rollback of 20261225110000_invite_policy.sql: additions are no longer judged, and what agents reported about their
-- sandbox is dropped. Accounts keep their sandbox_rule setting, which nothing reads any more. Clients that call the _v2
-- functions cannot add members until the release is installed again.
BEGIN;
SET LOCAL lock_timeout = '5s';
SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('gugu:foundation-install:v1', 0));
DO $order$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM gugu_install.releases WHERE version = '20261225110000_invite_policy')
       OR EXISTS (SELECT 1 FROM gugu_install.releases WHERE version <> 'foundation-v1' AND version > '20261225110000_invite_policy') THEN
        RAISE EXCEPTION '20261225110000_invite_policy rollback requires its release and no later release';
    END IF;
END $order$;

DO $rollback$
DECLARE saved record; permission record;
BEGIN
    FOR saved IN SELECT * FROM chat_private.invite_policy_predecessor LOOP
        EXECUTE saved.definition;
        EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC, anon, authenticated, service_role', saved.signature);
        FOR permission IN SELECT grantee, bool_or(is_grantable) AS grantable
            FROM aclexplode(saved.acl) WHERE privilege_type = 'EXECUTE' GROUP BY grantee LOOP
            EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO %s%s', saved.signature,
                CASE WHEN permission.grantee = 0 THEN 'PUBLIC' ELSE quote_ident(pg_get_userbyid(permission.grantee)) END,
                CASE WHEN permission.grantable THEN ' WITH GRANT OPTION' ELSE '' END);
        END LOOP;
    END LOOP;
END $rollback$;

DROP FUNCTION identity.create_group_bot_v2(text, text, text, boolean);
DROP FUNCTION chat.request_group_invitation_as_v2(text, text, text, text, boolean);
DROP FUNCTION chat.add_group_agent_v2(text, text, text, text, boolean, text, boolean);
DROP FUNCTION chat.check_invite_policy_as(text, text[], text);
DROP FUNCTION chat.require_invite_policy(text, text, text[], boolean);
DROP FUNCTION hooks.invite_policy(text, text, text[]);
DROP FUNCTION chat.invite_policy_default(text, text, text[], boolean);
DROP FUNCTION chat.has_unsandboxed_agent(text, text[]);
DROP FUNCTION chat.unsandboxed_agents(text, text[]);
DROP FUNCTION identity.sandbox_rule_on(text);
DROP FUNCTION identity.report_agent_sandbox(text, text, bigint, boolean);
DROP TABLE identity.agent_sandbox_reports;
DROP TABLE chat_private.invite_policy_predecessor;
DELETE FROM gugu_install.releases WHERE version = '20261225110000_invite_policy';
COMMIT;
