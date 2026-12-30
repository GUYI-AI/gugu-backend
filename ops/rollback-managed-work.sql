BEGIN;
SET LOCAL lock_timeout='5s';
SET LOCAL search_path=pg_catalog;
SELECT pg_advisory_xact_lock(hashtextextended('gugu:foundation-install:v1',0));
DO $$ BEGIN
  IF (SELECT max(version) FROM gugu_install.releases WHERE version<>'foundation-v1') IS DISTINCT FROM '20261231160100_managed_work'
    THEN RAISE EXCEPTION 'Rollback requires 20261231160100_managed_work as latest release'; END IF;
END $$;
DO $$ BEGIN
  IF EXISTS(SELECT FROM managed_runtime.jobs) THEN RAISE EXCEPTION 'Preserve existing work'; END IF;
END $$;
DROP FUNCTION managed_runtime.renew(uuid,bigint,uuid,uuid), managed_runtime.require_job(uuid,bigint,uuid,uuid),
 managed_runtime.claim(uuid), managed_runtime.enqueue(text,uuid,uuid,text,text,text),
 managed_runtime.valid(managed_runtime.jobs), managed_runtime.authorized(uuid,text,uuid,text),
 managed_runtime.can_deliver(text,text,text,uuid);
DROP TABLE managed_runtime.jobs;
DELETE FROM gugu_install.releases WHERE version='20261231160100_managed_work';
COMMIT;
