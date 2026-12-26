-- Reading friend requests cost more with every request anyone ever sent. friend_requests_live, a restrictive policy, is
-- checked before freq_select, so the server asked twice for every row of the table whether an account is live and only
-- then looked whose row it was. Now freq_select alone decides a read: it finds the caller's rows by index (sent by
-- them, received by them or by an agent of theirs) and asks for those whether both accounts are live. Who may read
-- which request is unchanged, and so is what a new request must pass.
--
-- The caller's agents are read once per query, not looked up again for each row.
--
-- On Supabase a policy statement locks tables of Auth, Storage and Realtime as well as its own, and requests lock some
-- of them in another order: a try gives up quickly and lets them pass (see 20261225104100). After ten tries the release
-- fails with 55P03 and changes nothing: run the installer again.
-- Rollback: ops/rollback-friend-requests-own-rows-first.sql
SET LOCAL lock_timeout = '40ms';

DO $policy$
BEGIN
    FOR try IN 1..10 LOOP
        BEGIN
            DROP POLICY friend_requests_live ON identity.friend_requests;
            CREATE POLICY friend_requests_live ON identity.friend_requests AS RESTRICTIVE FOR INSERT TO authenticated
                WITH CHECK (identity.user_is_live(sender_id) AND identity.user_is_live(receiver_id));
            ALTER POLICY freq_select ON identity.friend_requests USING (
                (sender_id = (SELECT auth.uid()::text)
                 OR receiver_id = ANY (ARRAY(
                        SELECT auth.uid()::text
                        UNION ALL
                        SELECT own.id FROM identity.users own
                         WHERE own.type = 'agent' AND own.owner_user_id = (SELECT auth.uid()::text))))
                AND identity.user_is_live(sender_id) AND identity.user_is_live(receiver_id));
            -- Received requests are read whether or not they are answered: this index replaces the one for pending rows.
            CREATE INDEX idx_freq_receiver ON identity.friend_requests USING btree (receiver_id, created_at DESC);
            DROP INDEX identity.idx_freq_receiver_pending;
            RETURN;
        EXCEPTION WHEN lock_not_available THEN
            IF try = 10 THEN RAISE; END IF;
        END;
        PERFORM pg_catalog.pg_sleep(0.2 + pg_catalog.random() * 0.3);
    END LOOP;
END $policy$;
