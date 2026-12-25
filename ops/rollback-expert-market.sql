-- Rollback of 20261225123000_expert_market.sql: experts installed from the market become the account's own, ones taken out of the list are
-- offered again, and save_expert is as before.
BEGIN;
SET LOCAL lock_timeout = '5s';
SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('gugu:foundation-install:v1', 0));
DO $order$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM gugu_install.releases WHERE version = '20261225123000_expert_market')
       OR EXISTS (SELECT 1 FROM gugu_install.releases WHERE version <> 'foundation-v1' AND version > '20261225123000_expert_market') THEN
        RAISE EXCEPTION '20261225123000_expert_market rollback requires its release and no later release';
    END IF;
END $order$;

DROP FUNCTION identity.install_market_expert(text,text,jsonb);
DROP FUNCTION identity.remove_expert(text);
DROP FUNCTION identity.expert_skills_as(text,text);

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
               updated_at = now()
         WHERE id = p_expert_id AND owner_user_id = account
        RETURNING id INTO saved;
        IF saved IS NULL THEN
            RAISE EXCEPTION 'save_expert: % is not an expert of this account', p_expert_id USING ERRCODE = '42501';
        END IF;
    END IF;
    RETURN saved;
END;
$$;
REVOKE ALL ON FUNCTION identity.save_expert(text,text,text,text,text,text[],text[],text) FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION identity.save_expert(text,text,text,text,text,text[],text[],text) TO authenticated;

DELETE FROM chat.app_installs WHERE app_id LIKE 'expert:%';
UPDATE identity.experts SET retired_at = NULL WHERE owner_user_id IS NOT NULL AND retired_at IS NOT NULL;
-- A deferred check queued by an earlier write in this transaction would refuse the ALTER.
SET CONSTRAINTS ALL IMMEDIATE;
ALTER TABLE identity.experts ADD CONSTRAINT experts_retired_platform_chk CHECK (retired_at IS NULL OR owner_user_id IS NULL);
DROP INDEX identity.experts_owner_market_id;
ALTER TABLE identity.experts DROP CONSTRAINT experts_market_chk, DROP COLUMN market_id, DROP COLUMN market_version;

DELETE FROM gugu_install.releases WHERE version = '20261225123000_expert_market';
NOTIFY pgrst, 'reload schema';
COMMIT;
