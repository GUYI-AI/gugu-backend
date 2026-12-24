-- An opening reader with a complete main page can ask to extend its stored tail. Its older
-- ranges still go through changed_message_ids, including edits, deletions and file events.
-- A short latest page then covers (latest_after, latest_seq], never an earlier hole.
-- A reader without an extend_tail range receives the original full page.
-- Rollback in ops/rollback-open-chat-extend-tail.sql.
SET LOCAL lock_timeout = '5s';

CREATE TABLE chat_private.open_chat_extend_tail_predecessor (definition text NOT NULL, acl aclitem[] NOT NULL);
REVOKE ALL ON chat_private.open_chat_extend_tail_predecessor FROM PUBLIC, anon, authenticated, service_role;
INSERT INTO chat_private.open_chat_extend_tail_predecessor
SELECT pg_get_functiondef(p.oid), COALESCE(p.proacl, acldefault('f', p.proowner)) FROM pg_proc p
 WHERE p.oid = 'chat.open_chat(text,bigint,jsonb,bigint)'::regprocedure;

DO $open$
DECLARE saved record; def text; permission record; marker text;
    decl constant text := 'v_latest jsonb;';
    read_tail constant text := 'IF COALESCE(p_tail_seq, 0) < c.next_message_seq - 1 THEN';
    project constant text := $part$SELECT COALESCE(jsonb_agg(chat.message_row(x.id) ORDER BY x.seq), '[]'::jsonb) INTO v_latest FROM (
            SELECT m.id, m.seq FROM chat.messages m$part$;
    identities constant text := 'jsonb_array_elements(v_changed || COALESCE(v_latest, ''[]''::jsonb))';
    answer constant text := 'RETURN jsonb_build_object(''ev'',';
BEGIN
    SELECT * INTO STRICT saved FROM chat_private.open_chat_extend_tail_predecessor;
    def := saved.definition;
    FOREACH marker IN ARRAY ARRAY[decl,read_tail,project,identities,answer] LOOP
        IF length(def) - length(replace(def, marker, '')) <> length(marker) THEN
            RAISE EXCEPTION 'Unexpected open_chat definition at %', marker;
        END IF;
    END LOOP;
    def := replace(def, decl, decl || ' v_latest_after bigint := 0; v_cached_people jsonb := ''[]''::jsonb;');
    -- A changed view has already reset both p_ranges and p_tail_seq. Require the marker
    -- on the actual main tail, so an older range cannot make us skip the gap before it.
    def := replace(def, read_tail, read_tail || $body$
        IF p_view_v IS NOT NULL AND p_tail_seq > 0 AND EXISTS (
            SELECT 1 FROM jsonb_array_elements(p_ranges) r
             WHERE r @> jsonb_build_object('to_seq', p_tail_seq, 'extend_tail', true)
               AND (r->>'from_seq' = '1' OR NOT EXISTS (
                   SELECT 1 FROM jsonb_array_elements(v_changed) d WHERE d->>'deleted_at' IS NOT NULL
               ))
        ) THEN
            v_latest_after := p_tail_seq;
        END IF;$body$);
    -- Keep the original visibility, ordering and page limit. An old reply or webhook
    -- can change its preview without an event on that row. Refresh it exactly once.
    -- If deletion may expose older rows before the stored range, keep the full page.
    def := replace(def, project, $part$SELECT
            COALESCE(jsonb_agg(chat.message_row(x.id) ORDER BY x.seq)
                FILTER (WHERE x.seq > v_latest_after), '[]'::jsonb),
            v_changed || COALESCE(jsonb_agg(chat.message_row(x.id) ORDER BY x.seq)
                FILTER (WHERE x.seq <= v_latest_after AND x.refresh_preview
                    AND NOT (v_changed @> jsonb_build_array(jsonb_build_object('id', x.id)))), '[]'::jsonb),
            COALESCE(jsonb_agg(jsonb_build_object('sender_user_id', x.sender_user_id, 'to_user_ids', x.to_user_ids))
                FILTER (WHERE x.seq <= v_latest_after AND NOT x.refresh_preview), '[]'::jsonb)
          INTO v_latest, v_changed, v_cached_people FROM (
            SELECT m.id, m.seq, m.sender_user_id, m.to_user_ids,
                   (m.reply_to_message_id IS NOT NULL OR m.via_webhook IS NOT NULL) AS refresh_preview
              FROM chat.messages m$part$);
    -- Keep the same identities as a full page, without resolving unchanged message bodies or files.
    def := replace(def, identities, 'jsonb_array_elements(v_changed || COALESCE(v_latest, ''[]''::jsonb) || v_cached_people)');
    def := replace(def, answer, $answer$RETURN CASE WHEN v_latest_after > 0 THEN jsonb_build_object('latest_after', v_latest_after)
        ELSE '{}'::jsonb END || jsonb_build_object('ev',$answer$);
    EXECUTE def;
    EXECUTE 'REVOKE ALL ON FUNCTION chat.open_chat(text,bigint,jsonb,bigint) FROM PUBLIC, anon, authenticated, service_role';
    FOR permission IN SELECT grantee, bool_or(is_grantable) AS grantable
        FROM aclexplode(saved.acl) WHERE privilege_type = 'EXECUTE' GROUP BY grantee LOOP
        EXECUTE format('GRANT EXECUTE ON FUNCTION chat.open_chat(text,bigint,jsonb,bigint) TO %s%s',
            CASE WHEN permission.grantee = 0 THEN 'PUBLIC' ELSE quote_ident(pg_get_userbyid(permission.grantee)) END,
            CASE WHEN permission.grantable THEN ' WITH GRANT OPTION' ELSE '' END);
    END LOOP;
END $open$;
