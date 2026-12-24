-- Rollback of 20261222170000_whisper_owner_party.sql: restore the three functions as they were installed before it and
-- drop the party check; the owners it reached read their conversations anew. Replacing a function closes it to API
-- roles, so whisper_visible_to gets its grants back.
BEGIN;
SET LOCAL lock_timeout = '5s';
SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('gugu:foundation-install:v1', 0));
DO $order$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM gugu_install.releases WHERE version = '20261222170000_whisper_owner_party')
       OR EXISTS (SELECT 1 FROM gugu_install.releases WHERE version <> 'foundation-v1' AND version > '20261222170000_whisper_owner_party') THEN
        RAISE EXCEPTION '20261222170000_whisper_owner_party rollback requires its release and no later release';
    END IF;
END $order$;

-- The owners whose view the release changed hold its whispers now: their view changes again, so they drop them.
DO $bump$
DECLARE r record;
BEGIN
    FOR r IN SELECT DISTINCT m.chat_id, u.owner_user_id
               FROM chat.messages m
              CROSS JOIN LATERAL unnest(ARRAY[m.sender_user_id] || COALESCE(m.to_user_ids, ARRAY[]::text[])) party(id)
               JOIN identity.users u ON u.id = party.id AND u.type = 'agent'
              WHERE m.is_whisper AND u.owner_user_id IS NOT NULL
                AND u.owner_user_id IS DISTINCT FROM m.sender_user_id
                AND NOT u.owner_user_id = ANY (COALESCE(m.to_user_ids, ARRAY[]::text[])) LOOP
        PERFORM chat.bump_view_v(r.chat_id, r.owner_user_id);
    END LOOP;
END $bump$;

DO $rollback$
DECLARE saved record;
BEGIN
    FOR saved IN SELECT definition FROM chat_private.whisper_owner_party_predecessor LOOP
        EXECUTE saved.definition;
    END LOOP;
END $rollback$;
REVOKE ALL ON FUNCTION chat.whisper_visible_to(boolean,text,text[],text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION chat.whisper_visible_to(boolean,text,text[],text) TO authenticated, service_role;
REVOKE ALL ON FUNCTION chat.publish_message_change(text,bigint,boolean) FROM PUBLIC, anon, authenticated, service_role;
DROP FUNCTION chat.is_whisper_party(text,text,text[]);
DROP TABLE chat_private.whisper_owner_party_predecessor;
DELETE FROM gugu_install.releases WHERE version = '20261222170000_whisper_owner_party';
COMMIT;
