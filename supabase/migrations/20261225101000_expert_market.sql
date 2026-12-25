-- Experts from the market. The market itself is files (GUYI-AI/gugu-apps, served from the download site); what an account
-- uses is a copy of one version in its own experts, so its agents carry it on every computer and it changes only when the
-- account asks for the update. market_id names the market's expert the copy came from, market_version the version.
--
-- Released clients read and write as before: both columns are empty for every expert there is today.
--
-- Rollback: ops/rollback-expert-market.sql
SET LOCAL lock_timeout = '5s';

ALTER TABLE identity.experts ADD COLUMN market_id text, ADD COLUMN market_version text;
ALTER TABLE identity.experts ADD CONSTRAINT experts_market_chk CHECK (
    (market_id IS NULL AND market_version IS NULL)
    OR (owner_user_id IS NOT NULL AND market_id ~ '^[a-z0-9][a-z0-9-]{0,63}$' AND market_version ~ '^\d{1,6}\.\d{1,6}\.\d{1,6}$'));
CREATE UNIQUE INDEX experts_owner_market_id ON identity.experts (owner_user_id, market_id) WHERE market_id IS NOT NULL;

-- An account takes an expert out of its list the way the platform retires a preset: the row stays, for the agents carrying
-- it. experts_as already leaves a retired row out of the list and reads it by id. experts_read stays as it is: an account
-- reads its own retired rows, so its pages can still show what such an agent carries, and the client leaves them out of the
-- list. (Changing a policy also makes Supabase lock the auth and storage tables.)
ALTER TABLE identity.experts DROP CONSTRAINT experts_retired_platform_chk;

-- Installs the market's expert p_market_id, or replaces the account's copy of it (an update, or one taken out before).
-- p_expert: name, profession, category, description, tags, quickPrompts, body, summary, avatar, localized, skills.
-- Returns the copy's id.
CREATE FUNCTION identity.install_market_expert(p_market_id text, p_version text, p_expert jsonb) RETURNS text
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

-- Takes one of the account's experts out of its list. An agent carrying it keeps it.
CREATE FUNCTION identity.remove_expert(p_expert_id text) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $$
BEGIN
    UPDATE identity.experts SET retired_at = now()
     WHERE id = p_expert_id AND owner_user_id = (
           -- As save_expert has it: an agent taken out of the account changes nothing of it, whatever its token still says.
           SELECT COALESCE(u.owner_user_id, u.id) FROM identity.users u WHERE u.id = (SELECT auth.uid())::text AND u.removed_at IS NULL);
    IF NOT FOUND THEN
        RAISE EXCEPTION 'remove_expert: % is not an expert of this account', p_expert_id USING ERRCODE = '42501';
    END IF;
END;
$$;
REVOKE ALL ON FUNCTION identity.remove_expert(text) FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION identity.remove_expert(text) TO authenticated;

-- An expert's skills, for an agent reading one it does not carry (agent_expert_skills_as has the ones it does): whatever
-- expert experts_as lets that agent read by id.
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

-- A copy the account rewrites is its own expert from then on: the market's updates would undo what it changed, and the
-- market's summary and translations describe a text that is gone. One taken out of the list is back in it.
CREATE OR REPLACE FUNCTION identity.save_expert(p_expert_id text, p_name text, p_profession text, p_category text, p_description text, p_tags text[], p_quick_prompts text[], p_body text) RETURNS text
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $$
DECLARE
    caller CONSTANT text := (SELECT auth.uid())::text;
    account text;
    agent text;
    saved text;
BEGIN
    SELECT COALESCE(u.owner_user_id, u.id), CASE WHEN u.owner_user_id IS NULL THEN NULL ELSE u.id END
      INTO account, agent
      FROM identity.users u WHERE u.id = caller AND u.removed_at IS NULL;
    IF account IS NULL THEN
        RAISE EXCEPTION 'save_expert: no live identity for the caller' USING ERRCODE = '42501';
    END IF;
    IF p_expert_id IS NULL THEN
        INSERT INTO identity.experts(owner_user_id, created_by_agent_id, name, profession, category, description,
                                     tags, quick_prompts, body)
        VALUES (account, agent, btrim(p_name), btrim(p_profession), p_category, btrim(p_description),
                p_tags, p_quick_prompts, p_body)
        RETURNING id INTO saved;
    ELSE
        UPDATE identity.experts
           SET name = btrim(p_name), profession = btrim(p_profession), category = p_category,
               description = btrim(p_description), tags = p_tags, quick_prompts = p_quick_prompts, body = p_body,
               market_id = NULL, market_version = NULL, summary = NULL, localized = '{}'::jsonb,
               retired_at = NULL, updated_at = now()
         WHERE id = p_expert_id AND owner_user_id = account
        RETURNING id INTO saved;
        IF saved IS NULL THEN
            RAISE EXCEPTION 'save_expert: % is not an expert of this account', p_expert_id USING ERRCODE = '42501';
        END IF;
    END IF;
    RETURN saved;
END;
$$;
-- Replacing a function closes it to API roles.
REVOKE ALL ON FUNCTION identity.save_expert(text,text,text,text,text,text[],text[],text) FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION identity.save_expert(text,text,text,text,text,text[],text[],text) TO authenticated;
