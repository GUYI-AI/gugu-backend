-- Undo ops/fill-profile-email-from-sign-in.sql: every profile it changed gets the address it had before, unless it has
-- changed since; those are left and counted. Accounts deleted since are skipped. If somebody has signed up with one of
-- the old addresses in the meantime, the unique constraint refuses and nothing is changed. The backup table goes with it.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '120s';

CREATE TEMP TABLE undo_targets ON COMMIT DROP AS
SELECT b.user_id, b.email_before, u.email IS NOT DISTINCT FROM b.email_after AS untouched
  FROM chat_private.profile_email_fill_backup b JOIN identity.users u ON u.id = b.user_id;

UPDATE identity.users u SET email = NULL FROM undo_targets t WHERE t.untouched AND t.user_id = u.id;
UPDATE identity.users u SET email = t.email_before
  FROM undo_targets t WHERE t.untouched AND t.user_id = u.id AND t.email_before IS NOT NULL;

SELECT count(*) FILTER (WHERE untouched) AS restored, count(*) FILTER (WHERE NOT untouched) AS changed_since_left_alone
  FROM undo_targets;
DROP TABLE chat_private.profile_email_fill_backup;
COMMIT;
