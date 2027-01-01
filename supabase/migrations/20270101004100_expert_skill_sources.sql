-- A skill is a folder (SKILL.md, scripts/, references/, assets/). Files beyond SKILL.md stay in the public repository that
-- keeps them; a skill row says which folder of which commit, and what its files hash to:
-- {"repo": "owner/name", "commit": "<40 hex>", "path": "folder/in/it", "sha256": "<hex>"}. The client fetches them from
-- GitHub and checks the hash. Skills written by an account have none.
--
-- Released clients read and write as before: the column is empty for every skill there is today, and they ignore the
-- extra column the two reads now return.
--
-- Rollback: ops/rollback-expert-skill-sources.sql
SET LOCAL lock_timeout = '5s';

ALTER TABLE identity.expert_skills ADD COLUMN source jsonb;
ALTER TABLE identity.expert_skills ADD CONSTRAINT expert_skills_source_check CHECK (source IS NULL OR COALESCE(
    jsonb_typeof(source) = 'object'
    AND source ->> 'repo' ~ '^[A-Za-z0-9-]+/[A-Za-z0-9._-]+$'
    AND source ->> 'commit' ~ '^[0-9a-f]{40}$'
    AND source ->> 'path' ~ '^[A-Za-z0-9._-]+(/[A-Za-z0-9._-]+)*$'
    AND source ->> 'path' !~ '(^|/)\.\.?(/|$)'
    AND source ->> 'sha256' ~ '^[0-9a-f]{64}$', false));

CREATE OR REPLACE FUNCTION identity.save_expert(p_expert_id text, p_name text, p_profession text, p_category text, p_description text, p_tags text[], p_quick_prompts text[], p_body text, p_skills jsonb) RETURNS text
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $$
DECLARE
    saved text;
    kept jsonb;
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
        -- A skill sent without the key keeps the source the same name had: rewriting its text does not lose its files.
        SELECT COALESCE(jsonb_object_agg(k.name, k.source) FILTER (WHERE k.source IS NOT NULL), '{}'::jsonb) INTO kept
          FROM identity.expert_skills k WHERE k.expert_id = saved;
        DELETE FROM identity.expert_skills WHERE expert_id = saved;
        INSERT INTO identity.expert_skills(expert_id, name, description, body, sort_order, source)
        SELECT saved, s.value ->> 'name', btrim(s.value ->> 'description'), s.value ->> 'body', (s.ordinality - 1)::integer,
               CASE WHEN s.value ? 'source' THEN NULLIF(s.value -> 'source', 'null'::jsonb) ELSE kept -> (s.value ->> 'name') END
          FROM jsonb_array_elements(p_skills) WITH ORDINALITY s;
    END IF;
    RETURN saved;
END;
$$;
REVOKE ALL ON FUNCTION identity.save_expert(text,text,text,text,text,text[],text[],text,jsonb) FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION identity.save_expert(text,text,text,text,text,text[],text[],text,jsonb) TO authenticated;

-- A function's returned columns change only by making it again.
DROP FUNCTION identity.agent_expert_skills_as(text);
CREATE FUNCTION identity.agent_expert_skills_as(p_as_user_id text) RETURNS TABLE(expert_id text, name text, description text, body text, updated_at timestamp with time zone, source jsonb)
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
        SELECT s.expert_id, s.name, s.description, s.body, s.updated_at, s.source
          FROM identity.agent_experts a JOIN identity.expert_skills s ON s.expert_id = a.expert_id
         WHERE a.agent_user_id = p_as_user_id
         ORDER BY s.sort_order, s.name;
END;
$$;
REVOKE ALL ON FUNCTION identity.agent_expert_skills_as(text) FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION identity.agent_expert_skills_as(text) TO authenticated;
SELECT identity.rate_limit('identity.agent_expert_skills_as', 'default');

DROP FUNCTION identity.expert_skills_as(text,text);
CREATE FUNCTION identity.expert_skills_as(p_as_user_id text, p_expert_id text) RETURNS TABLE(name text, description text, body text, source jsonb)
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO ''
    AS $$
    SELECT s.name, s.description, s.body, s.source
      FROM identity.experts_as(p_as_user_id, ARRAY[p_expert_id]) e JOIN identity.expert_skills s ON s.expert_id = e.id
     ORDER BY s.sort_order, s.name
$$;
REVOKE ALL ON FUNCTION identity.expert_skills_as(text,text) FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION identity.expert_skills_as(text,text) TO authenticated;
SELECT identity.rate_limit('identity.expert_skills_as', 'default');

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
        p_expert ->> 'body',
        -- The market's version is the whole skill: one it gives no source for has none, whatever the copy had.
        CASE WHEN jsonb_typeof(p_expert -> 'skills') = 'array' THEN COALESCE(
            (SELECT jsonb_agg(CASE WHEN jsonb_typeof(k.value) = 'object' THEN '{"source": null}'::jsonb || k.value ELSE k.value END ORDER BY k.ordinality)
               FROM jsonb_array_elements(p_expert -> 'skills') WITH ORDINALITY k), '[]'::jsonb)
        ELSE COALESCE(p_expert -> 'skills', '[]'::jsonb) END);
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
