BEGIN;
SET LOCAL lock_timeout = '5s';
SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('gugu:foundation-install:v1', 0));
DO $order$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM gugu_install.releases WHERE version = '20261226186800_archive_agent_detached')
       OR EXISTS (SELECT 1 FROM gugu_install.releases WHERE version <> 'foundation-v1' AND version > '20261226186800_archive_agent_detached') THEN
        RAISE EXCEPTION '20261226186800_archive_agent_detached rollback requires its release and no later release';
    END IF;
END $order$;

DROP FUNCTION identity.archive_agent_detached(text,text,uuid,bigint,timestamptz,jsonb);

DELETE FROM gugu_install.releases WHERE version = '20261226186800_archive_agent_detached';
NOTIFY pgrst, 'reload schema';
COMMIT;
