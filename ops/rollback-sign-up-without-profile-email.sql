-- Rollback of 20261226060000_sign_up_without_profile_email.sql: signing up copies the address into the profile again and
-- refuses one that another profile carries. Accounts created in between keep an empty profile address. Only the search
-- from before 20261226031500_search_by_verified_email reads it: to roll that release back too, run this file, then
-- ops/fill-profile-email-from-sign-in.sql, then its rollback.
BEGIN;
SET LOCAL lock_timeout = '5s';
SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('gugu:foundation-install:v1', 0));
DO $order$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM gugu_install.releases WHERE version = '20261226060000_sign_up_without_profile_email')
       OR EXISTS (SELECT 1 FROM gugu_install.releases WHERE version <> 'foundation-v1' AND version > '20261226060000_sign_up_without_profile_email') THEN
        RAISE EXCEPTION '20261226060000_sign_up_without_profile_email rollback requires its release and no later release';
    END IF;
END $order$;

CREATE OR REPLACE FUNCTION identity.handle_new_auth_user() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'identity', 'public', 'pg_catalog'
    AS $$
DECLARE
    v_display_name TEXT;
    v_avatar TEXT;
    v_constraint_name TEXT;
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

    IF NEW.email IS NOT NULL
       AND EXISTS (
           SELECT 1
           FROM identity.users AS existing
           WHERE lower(existing.email) = lower(NEW.email)
             AND existing.id <> NEW.id::text
       ) THEN
        RAISE EXCEPTION USING
            ERRCODE = '23505',
            MESSAGE = 'registration identity email conflicts with an existing identity record';
    END IF;

    BEGIN
        INSERT INTO identity.users (id, type, display_name, avatar, email, created_at, updated_at)
        VALUES (
            NEW.id::text,
            'human',
            v_display_name,
            v_avatar,
            NEW.email,
            now(),
            now()
        )
        ON CONFLICT (id) DO UPDATE SET
            email        = EXCLUDED.email,
            display_name = COALESCE(NULLIF(identity.users.display_name, ''), EXCLUDED.display_name),
            avatar       = CASE
                WHEN identity.is_valid_avatar_url(identity.users.avatar) THEN identity.users.avatar
                ELSE EXCLUDED.avatar
            END,
            updated_at   = now();
    EXCEPTION
        WHEN unique_violation THEN
            GET STACKED DIAGNOSTICS v_constraint_name = CONSTRAINT_NAME;
            IF v_constraint_name IN ('users_email_key', 'users_email_normalized_key') THEN
                RAISE EXCEPTION USING
                    ERRCODE = '23505',
                    MESSAGE = 'registration identity email conflicts with an existing identity record';
            END IF;
            RAISE;
    END;

    RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION identity.handle_new_auth_user() FROM PUBLIC, anon, authenticated, service_role;
DELETE FROM gugu_install.releases WHERE version = '20261226060000_sign_up_without_profile_email';
COMMIT;
