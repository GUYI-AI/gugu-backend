-- A whisper reaches the owners of the agents in it. Someone whispering to an agent, or an agent whispering to someone,
-- is seen by that agent's owner as well as by the sender and the recipients; another agent of the same owner still sees
-- nothing. The one rule (chat.whisper_visible_to) gains that clause, so RLS, history, search, counts, receipts, file
-- permits and revision events follow it. The owner of a whisper's agent also gets the new row live on their own channel
-- (`sent` with the row: a store write, no list or unread change), since the conversation channel carries only `hidden`.
-- Whispers already sent reach them through a view_v change (end of this file).
--
-- Cost: a public message costs what it did. A whisper calls chat.is_whisper_party, which probes ownership only when the
-- reader is not named in it: one primary-key lookup per party, whatever number of agents the reader owns. That call is
-- kept out of whisper_visible_to so it stays an expression the planner inlines; it and message_visible_at become
-- STABLE, which inlining requires once the body reads a table.
-- Rollback in ops/rollback-whisper-owner-party.sql.
SET LOCAL lock_timeout = '5s';

CREATE TABLE chat_private.whisper_owner_party_predecessor (definition text NOT NULL);
REVOKE ALL ON chat_private.whisper_owner_party_predecessor FROM PUBLIC, anon, authenticated, service_role;
INSERT INTO chat_private.whisper_owner_party_predecessor
SELECT pg_get_functiondef(p.oid) FROM pg_proc p
 WHERE p.oid IN ('chat.whisper_visible_to(boolean,text,text[],text)'::regprocedure,
                 'chat.message_visible_at(timestamptz,timestamptz,boolean,text,text[],text)'::regprocedure,
                 'chat.publish_message_change(text,bigint,boolean)'::regprocedure);

-- Whether p_actor is a party to a whisper: its sender, a recipient, or the owner of an agent among them.
CREATE FUNCTION chat.is_whisper_party(p_actor text, p_sender_user_id text, p_to_user_ids text[])
RETURNS boolean
LANGUAGE sql STABLE PARALLEL SAFE SECURITY DEFINER SET search_path = '' AS $function$
    SELECT COALESCE(p_actor OPERATOR(pg_catalog.=) p_sender_user_id OR p_actor OPERATOR(pg_catalog.=) ANY (p_to_user_ids), false)
        OR EXISTS (
            SELECT 1 FROM pg_catalog.unnest(ARRAY[p_sender_user_id] OPERATOR(pg_catalog.||) COALESCE(p_to_user_ids, ARRAY[]::pg_catalog.text[])) party(id)
              JOIN identity.users u ON u.id OPERATOR(pg_catalog.=) party.id
             WHERE u.type OPERATOR(pg_catalog.=) 'agent' AND u.owner_user_id OPERATOR(pg_catalog.=) p_actor)
$function$;
REVOKE ALL ON FUNCTION chat.is_whisper_party(text, text, text[]) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION chat.is_whisper_party(text, text, text[]) TO authenticated, service_role;

-- Each argument is used once, so the planner still inlines this into RLS and list readers even when the actor is a
-- sub-select; a public message never reaches the call.
CREATE OR REPLACE FUNCTION chat.whisper_visible_to(p_is_whisper boolean, p_sender_user_id text, p_to_user_ids text[], p_actor text)
RETURNS boolean
LANGUAGE sql STABLE PARALLEL SAFE AS $function$
    SELECT NOT COALESCE(p_is_whisper, false)
        OR COALESCE(chat.is_whisper_party(p_actor, p_sender_user_id, p_to_user_ids), false)
$function$;
REVOKE ALL ON FUNCTION chat.whisper_visible_to(boolean, text, text[], text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION chat.whisper_visible_to(boolean, text, text[], text) TO authenticated, service_role;
ALTER FUNCTION chat.message_visible_at(timestamptz, timestamptz, boolean, text, text[], text) STABLE;

DO $publish$
DECLARE def text; marker text;
    decl constant text := 'v_calls jsonb;';
    public_copy constant text := '    IF v_owner IS NOT NULL AND NOT m.is_whisper THEN';
BEGIN
    SELECT definition INTO STRICT def FROM chat_private.whisper_owner_party_predecessor
     WHERE definition LIKE '%FUNCTION chat.publish_message_change(%';
    FOREACH marker IN ARRAY ARRAY[decl, public_copy] LOOP
        IF length(def) - length(replace(def, marker, '')) <> length(marker) THEN
            RAISE EXCEPTION 'Unexpected publish_message_change definition at %', marker;
        END IF;
    END LOOP;
    def := replace(def, decl, decl || ' party_owner text;');
    def := replace(def, public_copy, $body$    -- The owners of the agents in a whisper see it too: each gets the row as their own copy, unless the
    -- whisper already reached them as its sender or a recipient.
    IF m.is_whisper THEN
        FOR party_owner IN SELECT DISTINCT u.owner_user_id
                             FROM unnest(ARRAY[m.sender_user_id] || COALESCE(m.to_user_ids, ARRAY[]::text[])) party(id)
                             JOIN identity.users u ON u.id = party.id AND u.type = 'agent'
                            WHERE u.owner_user_id IS NOT NULL
                              AND u.owner_user_id IS DISTINCT FROM m.sender_user_id
                              AND NOT u.owner_user_id = ANY (COALESCE(m.to_user_ids, ARRAY[]::text[]))
                            ORDER BY u.owner_user_id LOOP
            PERFORM chat.send_channel('user:' || party_owner, 'sent',
                jsonb_build_object('chat_id', m.chat_id, 'ev', p_ev, 'row', v_row));
        END LOOP;
    END IF;
$body$ || public_copy);
    EXECUTE def;
END $publish$;
REVOKE ALL ON FUNCTION chat.publish_message_change(text, bigint, boolean) FROM PUBLIC, anon, authenticated, service_role;

-- An owner's client stored the conversation with these whispers left out as not theirs: their view of it changes, so
-- the client drops what it holds and reads the conversation anew, whispers included.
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
