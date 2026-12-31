-- Rollback of 20261231080000_expert_skill_bundles.sql: skills keep their text and lose their archive.
BEGIN;
SET LOCAL lock_timeout = '5s';
SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('gugu:foundation-install:v1', 0));
DO $order$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM gugu_install.releases WHERE version = '20261231080000_expert_skill_bundles')
       OR EXISTS (SELECT 1 FROM gugu_install.releases WHERE version <> 'foundation-v1' AND version > '20261231080000_expert_skill_bundles') THEN
        RAISE EXCEPTION '20261231080000_expert_skill_bundles rollback requires its release and no later release';
    END IF;
END $order$;

CREATE OR REPLACE FUNCTION identity.save_expert(p_expert_id text, p_name text, p_profession text, p_category text, p_description text, p_tags text[], p_quick_prompts text[], p_body text, p_skills jsonb) RETURNS text
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $$
DECLARE
    saved text;
BEGIN
    IF p_skills IS NOT NULL AND jsonb_typeof(p_skills) <> 'array' THEN
        RAISE EXCEPTION 'save_expert: skills must be an array of {name, description, body}' USING ERRCODE = '22023';
    END IF;
    -- The eight-argument form owns who may save what; this one only adds the skills.
    saved := identity.save_expert(p_expert_id, p_name, p_profession, p_category, p_description, p_tags, p_quick_prompts, p_body);
    IF p_skills IS NOT NULL THEN
        IF EXISTS (SELECT 1 FROM jsonb_array_elements(p_skills) s
                    -- IS DISTINCT FROM: a missing key gives NULL, which <> would let through.
                    WHERE jsonb_typeof(s) IS DISTINCT FROM 'object' OR jsonb_typeof(s -> 'name') IS DISTINCT FROM 'string'
                       OR jsonb_typeof(s -> 'description') IS DISTINCT FROM 'string' OR jsonb_typeof(s -> 'body') IS DISTINCT FROM 'string') THEN
            RAISE EXCEPTION 'save_expert: each skill needs a string name, description and body' USING ERRCODE = '22023';
        END IF;
        DELETE FROM identity.expert_skills WHERE expert_id = saved;
        INSERT INTO identity.expert_skills(expert_id, name, description, body, sort_order)
        SELECT saved, s.value ->> 'name', btrim(s.value ->> 'description'), s.value ->> 'body', (s.ordinality - 1)::integer
          FROM jsonb_array_elements(p_skills) WITH ORDINALITY s;
    END IF;
    RETURN saved;
END;
$$;
REVOKE ALL ON FUNCTION identity.save_expert(text,text,text,text,text,text[],text[],text,jsonb) FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION identity.save_expert(text,text,text,text,text,text[],text[],text,jsonb) TO authenticated;

DROP FUNCTION identity.agent_expert_skills_as(text);
CREATE FUNCTION identity.agent_expert_skills_as(p_as_user_id text) RETURNS TABLE(expert_id text, name text, description text, body text, updated_at timestamp with time zone)
    LANGUAGE plpgsql STABLE SECURITY DEFINER
    SET search_path TO ''
    AS $$
DECLARE
    caller CONSTANT text := (SELECT auth.uid())::text;
BEGIN
    IF NOT EXISTS (SELECT 1 FROM identity.users u
                    WHERE u.id = p_as_user_id AND u.type = 'agent' AND u.removed_at IS NULL
                      AND (u.id = caller OR u.owner_user_id = caller)) THEN
        RAISE EXCEPTION 'agent_expert_skills_as: % is not this caller''s agent', p_as_user_id USING ERRCODE = '42501';
    END IF;
    RETURN QUERY
        SELECT s.expert_id, s.name, s.description, s.body, s.updated_at
          FROM identity.agent_experts a JOIN identity.expert_skills s ON s.expert_id = a.expert_id
         WHERE a.agent_user_id = p_as_user_id
         ORDER BY s.sort_order, s.name;
END;
$$;
REVOKE ALL ON FUNCTION identity.agent_expert_skills_as(text) FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION identity.agent_expert_skills_as(text) TO authenticated;

DROP FUNCTION identity.expert_skills_as(text,text);
CREATE FUNCTION identity.expert_skills_as(p_as_user_id text, p_expert_id text) RETURNS TABLE(name text, description text, body text)
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO ''
    AS $$
    SELECT s.name, s.description, s.body
      FROM identity.experts_as(p_as_user_id, ARRAY[p_expert_id]) e JOIN identity.expert_skills s ON s.expert_id = e.id
     ORDER BY s.sort_order, s.name
$$;
REVOKE ALL ON FUNCTION identity.expert_skills_as(text,text) FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION identity.expert_skills_as(text,text) TO authenticated;

CREATE OR REPLACE FUNCTION identity.install_market_expert(p_market_id text, p_version text, p_expert jsonb) RETURNS text
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $$
DECLARE
    account CONSTANT text := (SELECT identity.expert_account());
    copy text;
BEGIN
    IF account IS NULL THEN
        RAISE EXCEPTION 'install_market_expert: no live identity for the caller' USING ERRCODE = '42501';
    END IF;
    IF p_market_id IS NULL OR p_version IS NULL THEN
        RAISE EXCEPTION 'install_market_expert: a market id and a version are needed' USING ERRCODE = '22023';
    END IF;
    -- Two computers installing it at once make one copy.
    PERFORM pg_advisory_xact_lock(hashtextextended('expert-market:' || account || ':' || p_market_id, 0));
    SELECT e.id INTO copy FROM identity.experts e WHERE e.owner_user_id = account AND e.market_id = p_market_id;
    -- save_expert owns who may save what, and what an expert's texts and skills must be.
    copy := identity.save_expert(copy, p_expert ->> 'name', p_expert ->> 'profession', p_expert ->> 'category', p_expert ->> 'description',
        ARRAY(SELECT jsonb_array_elements_text(p_expert -> 'tags')), ARRAY(SELECT jsonb_array_elements_text(p_expert -> 'quickPrompts')),
        p_expert ->> 'body', COALESCE(p_expert -> 'skills', '[]'::jsonb));
    UPDATE identity.experts
       SET market_id = p_market_id, market_version = p_version,
           summary = p_expert ->> 'summary', avatar = p_expert ->> 'avatar', localized = COALESCE(p_expert -> 'localized', '{}'::jsonb)
     WHERE id = copy;
    -- Counted once per account beside the App market's installs (market_install_ranking, market_install_counts).
    INSERT INTO chat.app_installs(user_id, app_publisher, app_id) VALUES (account::uuid, 'gugu', 'expert:' || p_market_id)
    ON CONFLICT DO NOTHING;
    RETURN copy;
END;
$$;
REVOKE ALL ON FUNCTION identity.install_market_expert(text,text,jsonb) FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION identity.install_market_expert(text,text,jsonb) TO authenticated;

ALTER TABLE identity.expert_skills DROP CONSTRAINT expert_skills_bundle_check;
ALTER TABLE identity.expert_skills DROP COLUMN bundle;
DELETE FROM gugu_install.releases WHERE version = '20261231080000_expert_skill_bundles';
NOTIFY pgrst, 'reload schema';
COMMIT;
