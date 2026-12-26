-- Copies the address each person signs in with into identity.users.email, for the search from before
-- 20261226031500_search_by_verified_email. Needed only when that release is rolled back. Order:
--   1. ops/rollback-sign-up-without-profile-email.sql  (signing up copies the address again)
--   2. this file
--   3. ops/rollback-search-by-verified-email.sql
-- Accounts created under 20261226060000 have no profile address, and people who changed their address still have the old
-- one there. An old one may be what somebody else signs in with now, so the differing ones are emptied first; otherwise
-- that search would answer the old address with the wrong person. A person with no sign-in address ends up with none.
--
-- Every row changed is kept in the backup table with its value before. Rehearse with the same body ending in ROLLBACK
-- instead of COMMIT; the final SELECT reports what would change. Undo with
-- ops/rollback-fill-profile-email-from-sign-in.sql. While the backup table exists a second run
-- refuses, so it always describes one run. It holds addresses, also of accounts deleted since: drop it as soon as the
-- result is checked.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '120s';

DO $order$
BEGIN
    IF EXISTS (SELECT 1 FROM gugu_install.releases WHERE version = '20261226060000_sign_up_without_profile_email') THEN
        RAISE EXCEPTION 'run ops/rollback-sign-up-without-profile-email.sql first';
    END IF;
END $order$;

-- Beside the other unexposed helpers; no API role can read or write it.
CREATE TABLE chat_private.profile_email_fill_backup (
    user_id text PRIMARY KEY,
    email_before text,
    email_after text
);
REVOKE ALL ON chat_private.profile_email_fill_backup FROM PUBLIC, anon, authenticated, service_role, gugu_files;

-- If a profile without a sign-in record holds an address somebody signs in with, the unique constraint refuses below and
-- nothing is changed: decide about that profile first.
INSERT INTO chat_private.profile_email_fill_backup (user_id, email_before, email_after)
SELECT u.id, u.email, a.email
  FROM identity.users u JOIN auth.users a ON a.id::text = u.id
 WHERE lower(u.email) IS DISTINCT FROM lower(a.email);

UPDATE identity.users u SET email = NULL
  FROM chat_private.profile_email_fill_backup b WHERE b.user_id = u.id AND b.email_before IS NOT NULL;
UPDATE identity.users u SET email = b.email_after
  FROM chat_private.profile_email_fill_backup b WHERE b.user_id = u.id AND b.email_after IS NOT NULL;

SELECT count(*) FILTER (WHERE email_before IS NULL) AS filled, count(*) FILTER (WHERE email_before IS NOT NULL) AS replaced
  FROM chat_private.profile_email_fill_backup;
COMMIT;
