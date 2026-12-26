-- Signing up no longer copies the address into the profile or compares it with other profiles. The copy was never updated,
-- so an address its owner had given up stayed taken: signing up with it failed. The sign-in table decides alone
-- (auth.users: users_email_partial_key). Addresses already stored stay as they are; nothing reads them, and a later
-- release drops the column. Rollback: ops/rollback-sign-up-without-profile-email.sql
CREATE OR REPLACE FUNCTION identity.handle_new_auth_user() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'identity', 'public', 'pg_catalog'
    AS $$
DECLARE
    v_display_name TEXT;
    v_avatar TEXT;
BEGIN
    v_display_name := COALESCE(
        NULLIF(NEW.raw_user_meta_data->>'display_name', ''),
        NULLIF(NEW.raw_user_meta_data->>'nickname', ''),
        NULLIF(split_part(NEW.email, '@', 1), ''),
        'User'
    );

    v_avatar := NULLIF(btrim(NEW.raw_user_meta_data->>'avatar_url'), '');
    IF NOT identity.is_valid_avatar_url(v_avatar) THEN
        v_avatar := NULL;
    END IF;

    INSERT INTO identity.users (id, type, display_name, avatar, created_at, updated_at)
    VALUES (
        NEW.id::text,
        'human',
        v_display_name,
        v_avatar,
        now(),
        now()
    )
    ON CONFLICT (id) DO UPDATE SET
        display_name = COALESCE(NULLIF(identity.users.display_name, ''), EXCLUDED.display_name),
        avatar       = CASE
            WHEN identity.is_valid_avatar_url(identity.users.avatar) THEN identity.users.avatar
            ELSE EXCLUDED.avatar
        END,
        updated_at   = now();

    RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION identity.handle_new_auth_user() FROM PUBLIC, anon, authenticated, service_role;
