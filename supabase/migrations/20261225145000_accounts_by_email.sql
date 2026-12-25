-- Whom a full address finds besides the account that signs in with it. A deployment may know that an address belongs to
-- another account too, one it has proven the address for, and answers through hooks.accounts_by_email. search_users asks
-- only for a full address, adds those accounts to its matches, filters them like any other match, and lists first the
-- ones the caller needs no friendship with. Nothing answers until an extension replaces the hook. A hook that fails, or
-- waits more than 200ms for a lock, adds nobody. Rollback: ops/rollback-accounts-by-email.sql
SET LOCAL lock_timeout = '5s';

CREATE FUNCTION hooks.accounts_by_email(p_email text) RETURNS SETOF text
LANGUAGE sql STABLE SET search_path TO 'pg_catalog'
AS $$ SELECT NULL::text WHERE false $$;
REVOKE ALL ON FUNCTION hooks.accounts_by_email(text) FROM PUBLIC, anon, authenticated, service_role;

CREATE FUNCTION identity.accounts_by_email(p_email text) RETURNS text[]
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path TO '' SET lock_timeout TO '200ms'
AS $$
BEGIN
    RETURN ARRAY(SELECT hooks.accounts_by_email(lower(p_email)));
EXCEPTION WHEN OTHERS THEN
    -- The error's own text may carry account data or the address, so only its code is logged.
    RAISE LOG 'hooks.accounts_by_email failed (SQLSTATE %), so only sign-in addresses match', SQLSTATE;
    RETURN '{}';
END;
$$;
REVOKE ALL ON FUNCTION identity.accounts_by_email(text) FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION identity.search_users(p_query text) RETURNS TABLE(id text, gugu_number integer, display_name text, avatar text, bio text, type text, owner_user_id text, agent_public boolean, desired_status text, device_id text, created_at timestamp with time zone, updated_at timestamp with time zone)
    LANGUAGE plpgsql STABLE SECURITY DEFINER
    SET search_path TO 'identity', 'public', 'pg_catalog'
    AS $_$
DECLARE
    v_q     TEXT := btrim(p_query);
    v_me    TEXT := auth.uid()::text;
    -- LIKE 元字符转义:让查询串里的 % / _ 当字面量,不被用户注入成通配(子串搜索的 % 是我们自己加的）。
    v_like  TEXT := replace(replace(replace(v_q, '\', '\\'), '%', '\%'), '_', '\_');
    -- 完整邮箱(regex 白名单，之后只做等值匹配)。
    v_email BOOLEAN := v_q ~ '^[A-Za-z0-9._+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$';
    v_also  TEXT[] := '{}';
BEGIN
    IF v_q = '' THEN
        RETURN;
    END IF;
    -- 只有完整邮箱才问扩展；按名字、按号搜不多做任何事。
    IF v_email THEN
        v_also := identity.accounts_by_email(v_q);
    END IF;

    RETURN QUERY
    SELECT u.id, u.gugu_number, u.display_name, u.avatar, u.bio, u.type,
           u.owner_user_id, u.agent_public, u.desired_status, u.device_id,
           u.created_at, u.updated_at
    FROM identity.users u
    WHERE identity.user_is_live(u.id) AND u.id <> COALESCE(v_me, '')
      AND (
            -- 昵称子串(大小写不敏感)
            u.display_name ILIKE '%' || v_like || '%' ESCAPE '\'
            -- 咕咕号精确(纯数字查询时)。限 1-9 位:int4 上限 2147483647(10 位),9 位必然安全;
            -- 10 位以上的数字串不匹配此支(落空返回「未找到」),避免 v_q::integer 溢出使整个 RPC 报错。
            OR (v_q ~ '^\d{1,9}$' AND u.gugu_number = v_q::integer)
            -- 完整邮箱精确(等值,无通配 → 不可枚举;email 仅在此 definer 内被读，绝不返回):登录邮箱，或扩展认的账号
            OR (v_email AND (lower(u.email) = lower(v_q) OR u.id = ANY (v_also)))
          )
      -- agent 可见性:只找得到人和自己的 agent
      AND (u.type <> 'agent' OR u.owner_user_id = v_me)
    -- 同一邮箱可能对上两个账号:不需要加好友的排在前面。
    ORDER BY CASE WHEN v_email THEN chat.friendship_exempt(v_me, u.id) ELSE false END DESC,
             (u.gugu_number IS NOT NULL) DESC, u.display_name
    LIMIT 20;
END;
$_$;

-- Replacing a function runs the API-close guard, so its grants are stated again.
REVOKE ALL ON FUNCTION identity.search_users(text) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION identity.search_users(text) TO authenticated;
