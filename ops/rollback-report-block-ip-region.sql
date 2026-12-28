-- Rollback of 20261226179510_report_block_ip_region.sql: blocked people are seen and reach the blocker again, and reports and IP regions
-- are gone. The reports and the loaded IP ranges are deleted with their tables; export them first if they are wanted.
-- The blocked rows of chat.contacts stay. Clients of this release need it installed.
BEGIN;
SET LOCAL lock_timeout = '5s';
SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('gugu:foundation-install:v1', 0));
DO $order$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM gugu_install.releases WHERE version = '20261226179510_report_block_ip_region')
       OR EXISTS (SELECT 1 FROM gugu_install.releases WHERE version <> 'foundation-v1' AND version > '20261226179510_report_block_ip_region') THEN
        RAISE EXCEPTION '20261226179510_report_block_ip_region rollback requires its release and no later release';
    END IF;
END $order$;

CREATE OR REPLACE FUNCTION pg_temp.report_block_patch(p_function regprocedure, p_from text, p_to text) RETURNS void
LANGUAGE plpgsql AS $function$
DECLARE definition text := pg_get_functiondef(p_function);
BEGIN
    IF length(definition) - length(replace(definition, p_from, '')) <> length(p_from) THEN
        RAISE EXCEPTION 'Unexpected % definition at %', p_function, p_from;
    END IF;
    EXECUTE replace(definition, p_from, p_to);
END $function$;

SELECT pg_temp.report_block_patch('chat.message_wakes_agent(text,text,text,text,text,boolean,boolean,text[],boolean,text,text)',
    'p_agent_user_id IS DISTINCT FROM p_sender_user_id
        AND NOT chat_private.sender_blocked(p_agent_user_id, p_sender_user_id)',
    'p_agent_user_id IS DISTINCT FROM p_sender_user_id');
SELECT pg_temp.report_block_patch('chat.message_call_rows(text[])',
    'WHERE x.user_id IS DISTINCT FROM m.sender_user_id
           AND NOT chat_private.sender_blocked(x.user_id, m.sender_user_id)',
    'WHERE x.user_id IS DISTINCT FROM m.sender_user_id');
SELECT pg_temp.report_block_patch('chat.notify_agent_of_reaction()',
    'IF v_agent_id IS NULL OR v_agent_id = NEW.user_id OR chat_private.sender_blocked(v_agent_id, NEW.user_id) THEN',
    'IF v_agent_id IS NULL OR v_agent_id = NEW.user_id THEN');
SELECT pg_temp.report_block_patch('chat_private.require_human_friendship(text,text)',
    '  IF chat_private.blocked_between(p_user_a, p_user_b) THEN
    RAISE EXCEPTION ''contact_blocked'' USING ERRCODE = ''42501'', HINT = ''contact_blocked'';
  END IF;

  -- Same canonical relationship',
    '  -- Same canonical relationship');
SELECT pg_temp.report_block_patch('moments.can_view_post_author(text)',
    'OR (moments.is_friend(p_author_id) AND NOT chat_private.blocked_between((SELECT auth.uid()::text), p_author_id))',
    'OR moments.is_friend(p_author_id)');

SELECT pg_temp.report_block_patch('chat.lock_joiner_liveness()',
    'IF (SELECT auth.uid())::text <> NEW.user_id AND chat_private.sender_blocked(NEW.user_id, (SELECT auth.uid())::text)
       AND NOT EXISTS (SELECT 1 FROM chat.group_join_requests r
                        WHERE r.chat_id = NEW.chat_id AND r.requester_user_id = NEW.user_id) THEN
        RAISE EXCEPTION ''contact_blocked'' USING ERRCODE = ''42501'', HINT = ''contact_blocked'';
    END IF;
    PERFORM 1 FROM identity.member_liveness',
    'PERFORM 1 FROM identity.member_liveness');
REVOKE ALL ON FUNCTION chat.lock_joiner_liveness() FROM PUBLIC, anon, authenticated;
ALTER FUNCTION chat.message_wakes_agent(text,text,text,text,text,boolean,boolean,text[],boolean,text,text) IMMUTABLE;
REVOKE ALL ON FUNCTION chat.message_wakes_agent(text,text,text,text,text,boolean,boolean,text[],boolean,text,text),
    chat.message_call_rows(text[]), chat.notify_agent_of_reaction(), chat_private.require_human_friendship(text, text)
    FROM PUBLIC, anon, authenticated, service_role;
-- Replacing a function takes away the right to call it (gg_revoke_public_execute_on_functions).
REVOKE ALL ON FUNCTION moments.can_view_post_author(text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION moments.can_view_post_author(text) TO authenticated;

CREATE OR REPLACE FUNCTION chat.whisper_visible_to(p_is_whisper boolean, p_sender_user_id text, p_to_user_ids text[], p_actor text)
 RETURNS boolean
 LANGUAGE sql
 STABLE PARALLEL SAFE
AS $function$
    SELECT NOT COALESCE(p_is_whisper, false)
        OR COALESCE(chat.is_whisper_party(p_actor, p_sender_user_id, p_to_user_ids), false)
$function$
;
REVOKE ALL ON FUNCTION chat.whisper_visible_to(boolean, text, text[], text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION chat.whisper_visible_to(boolean, text, text[], text) TO authenticated, service_role;
ALTER FUNCTION chat.message_visible_at(timestamptz, timestamptz, boolean, text, text[], text) PARALLEL SAFE;
CREATE OR REPLACE FUNCTION chat_private.list_previews_of(p_viewer text, p_chat_ids text[])
 RETURNS TABLE(chat_id text, preview jsonb)
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
    SELECT s.id, CASE WHEN cur.visible THEN chat_private.list_message_preview(cur.m) ELSE older.preview END
      FROM unnest(p_chat_ids) s(id)
      LEFT JOIN chat_private.list_heads h ON h.chat_id = s.id
      LEFT JOIN LATERAL (
         SELECT m, chat_private.is_public_list_message(m)
                   AND (p_viewer IS NULL OR NOT (m.deleted_for_user_ids @> jsonb_build_array(p_viewer))) AS visible
           FROM chat.messages m WHERE m.chat_id = s.id AND m.seq = h.preview_seq LIMIT 1
      ) cur ON true
      LEFT JOIN LATERAL (
         SELECT chat_private.list_message_preview(o) AS preview FROM chat.messages o
          WHERE NOT COALESCE(cur.visible, false) AND h.preview_seq IS NOT NULL AND o.chat_id = s.id AND o.seq < h.preview_seq
            AND chat_private.is_public_list_message(o)
            AND (p_viewer IS NULL OR NOT (o.deleted_for_user_ids @> jsonb_build_array(p_viewer)))
          ORDER BY o.seq DESC LIMIT 1
      ) older ON true
$function$
;
REVOKE ALL ON FUNCTION chat_private.list_previews_of(text, text[]) FROM PUBLIC, anon, authenticated, service_role;

-- Each takes its trigger with it.
DROP FUNCTION identity.refuse_blocked_friend_request() CASCADE;
DROP FUNCTION chat_private.refuse_blocked_invitation() CASCADE;
DROP FUNCTION chat.guard_block() CASCADE;
DROP FUNCTION chat.apply_block() CASCADE;
DROP FUNCTION chat.flush_block_events() CASCADE;

DROP FUNCTION chat.my_blocks();
DROP FUNCTION chat_private.blocked_sender_ids(text);
DROP FUNCTION chat.report(text, text, text, text);
DROP FUNCTION chat.my_report_results();
DROP FUNCTION chat.ack_report_results(uuid[]);
DROP FUNCTION chat.console_reports(boolean, integer);
DROP FUNCTION chat.console_handle_report(uuid, text, text);
DROP TABLE chat.reports;
DROP FUNCTION identity.ip_region_of(text);
DROP TABLE identity.ip_regions;
DROP FUNCTION chat_private.blocked_between(text, text);
DROP FUNCTION chat_private.sender_blocked(text, text);
-- Last, and never queued for: a policy statement locks every table of Auth, Storage and Realtime until the commit.
DO $policy$
DECLARE give_up timestamptz := pg_catalog.clock_timestamp() + interval '1 second';
BEGIN
    LOOP
        BEGIN
            SET LOCAL lock_timeout = '10ms';
            ALTER POLICY messages_select_member ON chat.messages USING (
                deleted_at IS NULL
                AND (chat_id IN (SELECT chat.caller_member_chats_without_floor() UNION ALL SELECT chat_private.caller_archived_agent_dms())
                     OR chat.can_see_topic_message(chat_id, created_at, (SELECT auth.uid()::text)))
                AND chat.whisper_visible_to(is_whisper, sender_user_id, to_user_ids, (SELECT auth.uid()::text)));
            EXIT;
        EXCEPTION WHEN lock_not_available THEN
            IF pg_catalog.clock_timestamp() >= give_up THEN RAISE; END IF;
        END;
        PERFORM pg_catalog.pg_sleep(0.03);
    END LOOP;
END $policy$;
DROP FUNCTION chat.whisper_admits(boolean, text, text[], text);
DROP FUNCTION chat_private.caller_blocked_senders();

DELETE FROM gugu_install.releases WHERE version = '20261226179510_report_block_ip_region';
COMMIT;
