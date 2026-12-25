-- An extension may turn the sandbox rule on for an account, on top of the account's own setting. It can only add the
-- rule: nothing here turns it off.
CREATE FUNCTION hooks.sandbox_rule_required(p_user_id text) RETURNS boolean
LANGUAGE sql STABLE SET search_path TO 'pg_catalog'
AS $$ SELECT false $$;
REVOKE ALL ON FUNCTION hooks.sandbox_rule_required(text) FROM PUBLIC, anon, authenticated, service_role;

-- Whose switch counts: the account behind the actor, an agent's owner included. Only a plain false from the hook leaves
-- the rule to the account: an addition whose hook fails or answers nothing is judged with the rule on.
CREATE OR REPLACE FUNCTION identity.sandbox_rule_on(p_actor text) RETURNS boolean
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path TO ''
AS $$
DECLARE v_account text; v_own boolean;
BEGIN
    SELECT COALESCE(u.owner_user_id, u.id), COALESCE(s.config -> 'sandbox_rule' = 'true'::jsonb, false)
      INTO v_account, v_own
      FROM identity.users u
      LEFT JOIN identity.user_settings s ON s.user_id = COALESCE(u.owner_user_id, u.id) AND s.scope = 'user'
     WHERE u.id = p_actor;
    IF NOT FOUND THEN RETURN false; END IF;
    IF v_own THEN RETURN true; END IF;
    BEGIN
        RETURN COALESCE(hooks.sandbox_rule_required(v_account), true);
    EXCEPTION WHEN OTHERS THEN
        RAISE LOG 'hooks.sandbox_rule_required failed, so the sandbox rule applies: %', SQLERRM;
        RETURN true;
    END;
END;
$$;
REVOKE ALL ON FUNCTION identity.sandbox_rule_on(text) FROM PUBLIC, anon, authenticated, service_role;

-- For a client to show that the caller's own setting cannot turn the rule off. It answers about the caller only, and
-- fails where the hook gives no answer: a client must not tell the person something it does not know.
CREATE FUNCTION identity.sandbox_rule_required() RETURNS boolean
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path TO ''
AS $$
DECLARE v_account text; v_required boolean;
BEGIN
    SELECT COALESCE(u.owner_user_id, u.id) INTO v_account FROM identity.users u WHERE u.id = auth.uid()::text;
    IF NOT FOUND THEN RETURN false; END IF;
    v_required := hooks.sandbox_rule_required(v_account);
    IF v_required IS NULL THEN
        RAISE EXCEPTION 'hooks.sandbox_rule_required must answer true or false' USING ERRCODE = '22004';
    END IF;
    RETURN v_required;
END;
$$;
REVOKE ALL ON FUNCTION identity.sandbox_rule_required() FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION identity.sandbox_rule_required() TO authenticated;
