-- Rollback of 20261226040000_friend_requests_own_rows_first.sql: both policies and the index as they were. A policy
-- statement locks Auth, Storage and Realtime tables on Supabase: it waits 40 ms at most for each, then fails with 55P03
-- and changes nothing. Run it again.
BEGIN;
SET LOCAL lock_timeout = '40ms';
SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('gugu:foundation-install:v1', 0));
DO $order$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM gugu_install.releases WHERE version = '20261226040000_friend_requests_own_rows_first')
       OR EXISTS (SELECT 1 FROM gugu_install.releases WHERE version <> 'foundation-v1' AND version > '20261226040000_friend_requests_own_rows_first') THEN
        RAISE EXCEPTION '20261226040000_friend_requests_own_rows_first rollback requires its release and no later release';
    END IF;
END $order$;

-- Sign-ins and requests take these two before other tables, the policy statement after its own: take them first.
LOCK TABLE auth.audit_log_entries, auth.users IN ACCESS EXCLUSIVE MODE;
DROP POLICY friend_requests_live ON identity.friend_requests;
CREATE POLICY friend_requests_live ON identity.friend_requests AS RESTRICTIVE TO authenticated
    USING (identity.user_is_live(sender_id) AND identity.user_is_live(receiver_id))
    WITH CHECK (identity.user_is_live(sender_id) AND identity.user_is_live(receiver_id));
ALTER POLICY freq_select ON identity.friend_requests USING (sender_id = (SELECT auth.uid()::text)
    OR receiver_id = (SELECT auth.uid()::text)
    OR EXISTS (SELECT 1 FROM identity.users receiver
                WHERE receiver.id = friend_requests.receiver_id AND receiver.type = 'agent'
                  AND receiver.owner_user_id = (SELECT auth.uid()::text)));
CREATE INDEX idx_freq_receiver_pending ON identity.friend_requests USING btree (receiver_id, created_at DESC) WHERE status = 'pending';
DROP INDEX identity.idx_freq_receiver;

DELETE FROM gugu_install.releases WHERE version = '20261226040000_friend_requests_own_rows_first';
COMMIT;
