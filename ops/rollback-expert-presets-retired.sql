-- Rollback of 20261224120000_expert_presets_retired.sql: the retired presets are offered again, the three new ones are removed
-- (an agent carrying one is left without an expert), and the read rule, the list and the order are as before.
BEGIN;
SET LOCAL lock_timeout = '5s';
SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('gugu:foundation-install:v1', 0));
DO $order$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM gugu_install.releases WHERE version = '20261224120000_expert_presets_retired')
       OR EXISTS (SELECT 1 FROM gugu_install.releases WHERE version <> 'foundation-v1' AND version > '20261224120000_expert_presets_retired') THEN
        RAISE EXCEPTION '20261224120000_expert_presets_retired rollback requires its release and no later release';
    END IF;
END $order$;

DELETE FROM identity.experts WHERE owner_user_id IS NULL AND slug IN ('ppt', 'hz', 'job');

UPDATE identity.experts e SET sort_order = o.place
  FROM (VALUES ('ui', 0), ('cr', 2), ('gr', 9), ('mt', 16), ('eq', 18), ('lw', 19), ('lit', 22)) AS o(slug, place)
 WHERE e.slug = o.slug AND e.owner_user_id IS NULL;

CREATE OR REPLACE FUNCTION identity.experts_as(p_as_user_id text, p_ids text[] DEFAULT NULL::text[], p_kind text DEFAULT NULL::text) RETURNS SETOF identity.experts
    LANGUAGE plpgsql STABLE SECURITY DEFINER
    SET search_path TO ''
    AS $$
DECLARE
    caller CONSTANT text := (SELECT auth.uid())::text;
    account text;
BEGIN
    SELECT u.owner_user_id INTO account FROM identity.users u
     WHERE u.id = p_as_user_id AND u.type = 'agent' AND u.removed_at IS NULL
       AND (u.id = caller OR u.owner_user_id = caller);
    IF account IS NULL THEN
        RAISE EXCEPTION 'experts_as: % is not this caller''s agent', p_as_user_id USING ERRCODE = '42501';
    END IF;
    RETURN QUERY
        SELECT e.* FROM identity.experts e
         WHERE (e.owner_user_id IS NULL OR e.owner_user_id = account)
           AND (p_ids IS NULL OR e.id = ANY (p_ids))
           AND (p_kind IS NULL OR e.kind = p_kind)
         ORDER BY e.sort_order, e.created_at;
END;
$$;
REVOKE ALL ON FUNCTION identity.experts_as(text,text[],text) FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION identity.experts_as(text,text[],text) TO authenticated;

DROP POLICY experts_read ON identity.experts;
CREATE POLICY experts_read ON identity.experts FOR SELECT TO authenticated
    USING (owner_user_id IS NULL OR owner_user_id = (SELECT identity.expert_account()));
-- A deferred check queued by an earlier write in this transaction would refuse the ALTER.
SET CONSTRAINTS ALL IMMEDIATE;
ALTER TABLE identity.experts DROP COLUMN retired_at;
DELETE FROM gugu_install.releases WHERE version = '20261224120000_expert_presets_retired';
COMMIT;
