-- Report a message or a person, block a person, and show where an account was last seen from.
--
-- Block: a row of chat.contacts with state 'blocked'. It covers the blocked person's agents, and counts for the
-- blocker's agents. A blocked sender is not there for the blocker: the rule every reader already asks
-- (chat.whisper_visible_to) says so, so history, search, previews, unread, receipts, pushes and agents follow it; such
-- a sender's message calls nobody of the blocker's and wakes none of their agents. Between the two there is no direct
-- message, no friend request, and no pulling the blocker into a group. Friendship and shared groups stay, so unblocking
-- gives everything back. Live rows on a shared channel reach every member; the client leaves them out
-- (chat.my_blocks).
--
-- Report: chat.reports, written by chat.report and handled by the service role. A report keeps its own copy of what was
-- said and outlives both accounts.
--
-- IP region: identity.ip_region_of reads the address the sign-in service already holds for the account's latest app
-- session and answers its region from identity.ip_regions. Nothing about the address is stored. The table is empty
-- until the operator loads it (scripts/load-ip-regions.mjs); an empty table answers null.
--
-- Cost: functions reading messages ask chat_private.sender_blocked, which reads the list once per transaction and then
-- only compares strings, about 2.5 microseconds a row; the table's row security reads it once per query. chat.whisper_visible_to and chat.message_visible_at become PARALLEL RESTRICTED,
-- which setting that per-transaction value requires.
-- Rollback in ops/rollback-report-block-ip-region.sql.
SET LOCAL lock_timeout = '5s';

-- ---------------------------------------------------------------------------------------------------- block

-- Whom p_reader (a person, or an agent standing for its owner) does not see: whom they blocked, and those people's
-- agents. Not in an exposed schema: it answers about anyone.
CREATE FUNCTION chat_private.blocked_sender_ids(p_reader text) RETURNS text[]
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $function$
    SELECT COALESCE(pg_catalog.array_agg(u.id), '{}')
      FROM chat.contacts c
      JOIN identity.users u ON u.id = c.contact_user_id OR (u.type = 'agent' AND u.owner_user_id = c.contact_user_id)
     WHERE c.state = 'blocked'
       AND c.owner_user_id = COALESCE((SELECT r.owner_user_id FROM identity.users r
                                        WHERE r.id = p_reader AND r.type = 'agent'), p_reader)
$function$;
REVOKE ALL ON FUNCTION chat_private.blocked_sender_ids(text) FROM PUBLIC, anon, authenticated, service_role;

-- The same for the signed-in caller, for row security to ask once per query.
CREATE FUNCTION chat_private.caller_blocked_senders() RETURNS text[]
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $function$
    SELECT chat_private.blocked_sender_ids((SELECT auth.uid()::text))
$function$;
REVOKE ALL ON FUNCTION chat_private.caller_blocked_senders() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION chat_private.caller_blocked_senders() TO authenticated, service_role;

-- Whether p_reader does not see p_sender.
CREATE FUNCTION chat_private.sender_blocked(p_reader text, p_sender text) RETURNS boolean
LANGUAGE plpgsql STABLE PARALLEL RESTRICTED SECURITY DEFINER SET search_path = '' AS $function$
DECLARE
    hidden text := pg_catalog.current_setting('gugu.blocked_senders', true);
BEGIN
    IF p_reader IS NULL OR p_sender IS NULL THEN RETURN false; END IF;
    -- @@@blocked-cache - "<reader>|<ids>," for the last reader asked about, this transaction only.
    IF hidden IS NULL OR NOT pg_catalog.starts_with(hidden, p_reader || '|') THEN
        hidden := p_reader || '|,' || pg_catalog.array_to_string(chat_private.blocked_sender_ids(p_reader), ',') || ',';
        PERFORM pg_catalog.set_config('gugu.blocked_senders', hidden, true);
    END IF;
    RETURN pg_catalog.strpos(hidden, ',' || p_sender || ',') > 0;
END $function$;
REVOKE ALL ON FUNCTION chat_private.sender_blocked(text, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION chat_private.sender_blocked(text, text) TO service_role;

-- The whisper half of the rule, on its own for row security below.
CREATE FUNCTION chat.whisper_admits(p_is_whisper boolean, p_sender_user_id text, p_to_user_ids text[], p_actor text)
RETURNS boolean
LANGUAGE sql STABLE PARALLEL SAFE AS $function$
    SELECT NOT COALESCE(p_is_whisper, false)
        OR COALESCE(chat.is_whisper_party(p_actor, p_sender_user_id, p_to_user_ids), false)
$function$;
REVOKE ALL ON FUNCTION chat.whisper_admits(boolean, text, text[], text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION chat.whisper_admits(boolean, text, text[], text) TO authenticated, service_role;

CREATE OR REPLACE FUNCTION chat.whisper_visible_to(p_is_whisper boolean, p_sender_user_id text, p_to_user_ids text[], p_actor text)
RETURNS boolean
LANGUAGE sql STABLE PARALLEL RESTRICTED AS $function$
    SELECT chat.whisper_admits(p_is_whisper, p_sender_user_id, p_to_user_ids, p_actor)
       AND NOT chat_private.sender_blocked(p_actor, p_sender_user_id)
$function$;
-- Internal from here on: it takes any reader, so only the server and functions running as their owner call it.
REVOKE ALL ON FUNCTION chat.whisper_visible_to(boolean, text, text[], text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION chat.whisper_visible_to(boolean, text, text[], text) TO service_role;
ALTER FUNCTION chat.message_visible_at(timestamptz, timestamptz, boolean, text, text[], text) PARALLEL RESTRICTED;


CREATE OR REPLACE FUNCTION chat_private.list_previews_of(p_viewer text, p_chat_ids text[])
RETURNS TABLE(chat_id text, preview jsonb)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO '' AS $function$
    SELECT s.id, CASE WHEN cur.visible THEN chat_private.list_message_preview(cur.m) ELSE older.preview END
      FROM unnest(p_chat_ids) s(id)
      LEFT JOIN chat_private.list_heads h ON h.chat_id = s.id
      LEFT JOIN LATERAL (
         SELECT m, chat_private.is_public_list_message(m)
                   AND (p_viewer IS NULL OR NOT (m.deleted_for_user_ids @> jsonb_build_array(p_viewer)))
                   AND NOT chat_private.sender_blocked(p_viewer, m.sender_user_id) AS visible
           FROM chat.messages m WHERE m.chat_id = s.id AND m.seq = h.preview_seq LIMIT 1
      ) cur ON true
      LEFT JOIN LATERAL (
         SELECT chat_private.list_message_preview(o) AS preview FROM chat.messages o
          WHERE NOT COALESCE(cur.visible, false) AND h.preview_seq IS NOT NULL AND o.chat_id = s.id AND o.seq < h.preview_seq
            AND chat_private.is_public_list_message(o)
            AND (p_viewer IS NULL OR NOT (o.deleted_for_user_ids @> jsonb_build_array(p_viewer)))
            AND NOT chat_private.sender_blocked(p_viewer, o.sender_user_id)
          ORDER BY o.seq DESC LIMIT 1
      ) older ON true
$function$;

-- The two rules that decide who a message reaches, patched in place so the rest of each stays as it is.
CREATE OR REPLACE FUNCTION pg_temp.report_block_patch(p_function regprocedure, p_from text, p_to text) RETURNS void
LANGUAGE plpgsql AS $function$
DECLARE definition text := pg_get_functiondef(p_function);
BEGIN
    IF length(definition) - length(replace(definition, p_from, '')) <> length(p_from) THEN
        RAISE EXCEPTION 'Unexpected % definition at %', p_function, p_from;
    END IF;
    EXECUTE replace(definition, p_from, p_to);
END $function$;

-- A message of a blocked sender wakes none of the blocker's agents.
SELECT pg_temp.report_block_patch('chat.message_wakes_agent(text,text,text,text,text,boolean,boolean,text[],boolean,text,text)',
    'p_agent_user_id IS DISTINCT FROM p_sender_user_id',
    'p_agent_user_id IS DISTINCT FROM p_sender_user_id
        AND NOT chat_private.sender_blocked(p_agent_user_id, p_sender_user_id)');
ALTER FUNCTION chat.message_wakes_agent(text,text,text,text,text,boolean,boolean,text[],boolean,text,text) STABLE;
-- And calls none of the blocker's people.
SELECT pg_temp.report_block_patch('chat.message_call_rows(text[])',
    'WHERE x.user_id IS DISTINCT FROM m.sender_user_id',
    'WHERE x.user_id IS DISTINCT FROM m.sender_user_id
           AND NOT chat_private.sender_blocked(x.user_id, m.sender_user_id)');
-- Nor does their reaction.
SELECT pg_temp.report_block_patch('chat.notify_agent_of_reaction()',
    'IF v_agent_id IS NULL OR v_agent_id = NEW.user_id THEN',
    'IF v_agent_id IS NULL OR v_agent_id = NEW.user_id OR chat_private.sender_blocked(v_agent_id, NEW.user_id) THEN');
REVOKE ALL ON FUNCTION chat.message_wakes_agent(text,text,text,text,text,boolean,boolean,text[],boolean,text,text),
    chat.message_call_rows(text[]), chat.notify_agent_of_reaction(), chat_private.list_previews_of(text, text[])
    FROM PUBLIC, anon, authenticated, service_role;

-- Either of two accounts (an agent counts as its owner) has blocked the other.
CREATE FUNCTION chat_private.blocked_between(p_one text, p_other text) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $function$
    SELECT EXISTS (
        SELECT 1
          FROM (SELECT COALESCE((SELECT u.owner_user_id FROM identity.users u WHERE u.id = p_one AND u.type = 'agent'), p_one) AS a,
                       COALESCE((SELECT u.owner_user_id FROM identity.users u WHERE u.id = p_other AND u.type = 'agent'), p_other) AS b) p
          JOIN chat.contacts c ON c.state = 'blocked'
           AND ((c.owner_user_id = p.a AND c.contact_user_id IN (p.b, p_other))
             OR (c.owner_user_id = p.b AND c.contact_user_id IN (p.a, p_one))))
$function$;
REVOKE ALL ON FUNCTION chat_private.blocked_between(text, text) FROM PUBLIC, anon, authenticated, service_role;

-- No direct message between them: before friendship, so that nobody exempt from it passes either.
SELECT pg_temp.report_block_patch('chat_private.require_human_friendship(text,text)',
    '  -- Same canonical relationship',
    '  IF chat_private.blocked_between(p_user_a, p_user_b) THEN
    RAISE EXCEPTION ''contact_blocked'' USING ERRCODE = ''42501'', HINT = ''contact_blocked'';
  END IF;

  -- Same canonical relationship');
REVOKE ALL ON FUNCTION chat_private.require_human_friendship(text, text) FROM PUBLIC, anon, authenticated, service_role;

-- @@@after-row - both triggers on tables a client writes run AFTER, so row security has decided who may write the row
-- before either looks at anybody.
CREATE FUNCTION identity.refuse_blocked_friend_request() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $function$
BEGIN
    IF chat_private.blocked_between(NEW.sender_id, NEW.receiver_id) THEN
        RAISE EXCEPTION 'contact_blocked' USING ERRCODE = '42501', HINT = 'contact_blocked';
    END IF;
    RETURN NULL;
END $function$;
REVOKE ALL ON FUNCTION identity.refuse_blocked_friend_request() FROM PUBLIC, anon, authenticated, service_role;
CREATE TRIGGER friend_requests_refuse_blocked AFTER INSERT ON identity.friend_requests
    FOR EACH ROW EXECUTE FUNCTION identity.refuse_blocked_friend_request();

-- A blocked person cannot invite the blocker or seat them. Joining by oneself, and being approved after asking, stay.
CREATE FUNCTION chat_private.refuse_blocked_invitation() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $function$
BEGIN
    IF chat_private.sender_blocked(NEW.invitee_user_id, NEW.inviter_user_id) THEN
        RAISE EXCEPTION 'contact_blocked' USING ERRCODE = '42501', HINT = 'contact_blocked';
    END IF;
    RETURN NEW;
END $function$;
REVOKE ALL ON FUNCTION chat_private.refuse_blocked_invitation() FROM PUBLIC, anon, authenticated, service_role;
CREATE TRIGGER group_invitations_refuse_blocked BEFORE INSERT ON chat.group_invitations
    FOR EACH ROW EXECUTE FUNCTION chat_private.refuse_blocked_invitation();

-- Nobody is seated by someone they blocked. In the check every new seat already passes: a trigger of its own would make
-- the rollback lock every membership write.
SELECT pg_temp.report_block_patch('chat.lock_joiner_liveness()',
    'PERFORM 1 FROM identity.member_liveness',
    'IF (SELECT auth.uid())::text <> NEW.user_id AND chat_private.sender_blocked(NEW.user_id, (SELECT auth.uid())::text)
       AND NOT EXISTS (SELECT 1 FROM chat.group_join_requests r
                        WHERE r.chat_id = NEW.chat_id AND r.requester_user_id = NEW.user_id) THEN
        RAISE EXCEPTION ''contact_blocked'' USING ERRCODE = ''42501'', HINT = ''contact_blocked'';
    END IF;
    PERFORM 1 FROM identity.member_liveness');
REVOKE ALL ON FUNCTION chat.lock_joiner_liveness() FROM PUBLIC, anon, authenticated;

-- Moments: neither sees the other's.
SELECT pg_temp.report_block_patch('moments.can_view_post_author(text)',
    'OR moments.is_friend(p_author_id)',
    'OR (moments.is_friend(p_author_id) AND NOT chat_private.blocked_between((SELECT auth.uid()::text), p_author_id))');
REVOKE ALL ON FUNCTION moments.can_view_post_author(text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION moments.can_view_post_author(text) TO authenticated;

CREATE FUNCTION chat.guard_block() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $function$
BEGIN
    IF NEW.state = 'blocked' AND EXISTS (SELECT 1 FROM identity.users u
         WHERE u.id = NEW.contact_user_id AND u.type = 'agent' AND u.owner_user_id = NEW.owner_user_id) THEN
        RAISE EXCEPTION 'cannot_block_own_agent' USING ERRCODE = '22023';
    END IF;
    RETURN NULL;
END $function$;
REVOKE ALL ON FUNCTION chat.guard_block() FROM PUBLIC, anon, authenticated, service_role;
CREATE TRIGGER contacts_guard_block AFTER INSERT OR UPDATE ON chat.contacts
    FOR EACH ROW EXECUTE FUNCTION chat.guard_block();

-- A block made or lifted changes what the blocker sees in every conversation the two share: their clients read those
-- again (@@@view-v), on every device.
CREATE FUNCTION chat.apply_block() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $function$
DECLARE
    blocker text := CASE WHEN TG_OP = 'DELETE' THEN OLD.owner_user_id ELSE NEW.owner_user_id END;
    other text := CASE WHEN TG_OP = 'DELETE' THEN OLD.contact_user_id ELSE NEW.contact_user_id END;
    theirs text[];
    rooms text[];
    room text;
BEGIN
    IF (TG_OP <> 'INSERT' AND OLD.state = 'blocked') IS NOT DISTINCT FROM (TG_OP <> 'DELETE' AND NEW.state = 'blocked') THEN
        RETURN NULL;
    END IF;
    PERFORM set_config('gugu.blocked_senders', '', true);
    SELECT array_agg(u.id) INTO theirs FROM identity.users u
     WHERE u.id = other OR (u.type = 'agent' AND u.owner_user_id = other);
    SELECT COALESCE(array_agg(c.id ORDER BY c.id), '{}') INTO rooms FROM chat.chats c
     WHERE EXISTS (SELECT 1 FROM chat.active_members m WHERE m.chat_id = COALESCE(c.source_chat_id, c.id) AND m.user_id = blocker)
       AND EXISTS (SELECT 1 FROM chat.active_members m WHERE m.chat_id = COALESCE(c.source_chat_id, c.id) AND m.user_id = ANY (theirs));
    PERFORM chat.lock_lines(rooms); -- @@@line-first: the lines before any row a message insert also writes
    FOREACH room IN ARRAY rooms LOOP
        PERFORM chat.bump_view_v(room, blocker);
        PERFORM chat.note_chat_event(room, 'mine|' || room || '|' || blocker);
        -- What already calls the blocker from that sender stops counting.
        IF TG_OP <> 'DELETE' AND NEW.state = 'blocked' THEN
            DELETE FROM chat.message_calls mc USING chat.messages m
             WHERE mc.chat_id = room AND mc.user_id = blocker AND m.id = mc.message_id AND m.sender_user_id = ANY (theirs);
        END IF;
    END LOOP;
    -- How things stand between the two changed: their other devices read the block list again.
    PERFORM chat.publish_user_revision(blocker, 'friendship_changed',
        jsonb_build_object('user_a_id', LEAST(blocker, other), 'user_b_id', GREATEST(blocker, other)), false);
    RETURN NULL;
END $function$;
REVOKE ALL ON FUNCTION chat.apply_block() FROM PUBLIC, anon, authenticated, service_role;
CREATE TRIGGER contacts_apply_block AFTER INSERT OR UPDATE OR DELETE ON chat.contacts
    FOR EACH ROW EXECUTE FUNCTION chat.apply_block();
-- Its own flush function, so that the rollback can drop the trigger with it.
CREATE FUNCTION chat.flush_block_events() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $function$
BEGIN
    PERFORM chat.flush_chat_events();
    RETURN NULL;
END $function$;
REVOKE ALL ON FUNCTION chat.flush_block_events() FROM PUBLIC, anon, authenticated, service_role;
CREATE CONSTRAINT TRIGGER contacts_apply_block_flush AFTER INSERT OR UPDATE OR DELETE ON chat.contacts
    DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION chat.flush_block_events();

-- The people I blocked, each with the ids whose messages are theirs.
CREATE FUNCTION chat.my_blocks() RETURNS TABLE(user_id text, display_name text, avatar text, sender_ids text[])
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $function$
    SELECT u.id, u.display_name, u.avatar,
           ARRAY[u.id] || ARRAY(SELECT a.id FROM identity.users a WHERE a.type = 'agent' AND a.owner_user_id = u.id)
      FROM chat.contacts c JOIN identity.users u ON u.id = c.contact_user_id
     WHERE c.owner_user_id = (SELECT auth.uid())::text AND c.state = 'blocked'
     ORDER BY c.updated_at DESC, u.id
$function$;
REVOKE ALL ON FUNCTION chat.my_blocks() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION chat.my_blocks() TO authenticated;

-- ---------------------------------------------------------------------------------------------------- report

CREATE TABLE chat.reports (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    reporter_user_id text REFERENCES identity.users(id) ON DELETE SET NULL,
    kind text NOT NULL,
    -- Who said it, or who is reported. No foreign key: the record outlives the account.
    target_user_id text,
    chat_id text,
    message_id text,
    reason text NOT NULL,
    note text,
    snapshot text,
    created_at timestamptz NOT NULL DEFAULT now(),
    handled_at timestamptz,
    handled_by text,
    outcome text,
    seen_at timestamptz,
    CONSTRAINT reports_reason_check CHECK (reason IN ('spam', 'abuse', 'porn', 'fraud', 'illegal', 'other')),
    CONSTRAINT reports_note_check CHECK (char_length(note) <= 500),
    CONSTRAINT reports_outcome_check CHECK (outcome IN ('removed', 'banned', 'no_violation')),
    CONSTRAINT reports_handled_check CHECK ((handled_at IS NULL) = (outcome IS NULL))
);
ALTER TABLE chat.reports ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON chat.reports FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON chat.reports TO service_role;
CREATE UNIQUE INDEX reports_one_open ON chat.reports (reporter_user_id, kind, (COALESCE(message_id, target_user_id)))
    WHERE handled_at IS NULL;
CREATE INDEX reports_open ON chat.reports (created_at) WHERE handled_at IS NULL;
CREATE INDEX reports_reporter_result ON chat.reports (reporter_user_id) WHERE handled_at IS NOT NULL AND seen_at IS NULL;

-- p_kind 'message': p_target_id is a message the caller can read. 'user': an account. A second report of the same thing
-- while the first is open changes nothing.
CREATE FUNCTION chat.report(p_kind text, p_target_id text, p_reason text, p_note text DEFAULT NULL) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $function$
DECLARE
    me text := (SELECT auth.uid())::text;
    said chat.messages%ROWTYPE;
    target text;
    shot text;
BEGIN
    IF me IS NULL THEN RAISE EXCEPTION 'Not authenticated' USING ERRCODE = '42501'; END IF;
    IF p_kind = 'message' THEN
        IF NOT chat.can_read_message(p_target_id, me) THEN
            RAISE EXCEPTION 'report_target_not_found' USING ERRCODE = '42501';
        END IF;
        SELECT * INTO said FROM chat.messages WHERE id = p_target_id;
        target := said.sender_user_id;
        shot := left(concat_ws(E'\n', CASE WHEN said.content_type <> 'text' THEN '[' || said.content_type || ']' END,
                               said.content), 4000);
    ELSIF p_kind = 'user' THEN
        SELECT u.id, left(concat_ws(E'\n', u.display_name, u.bio, u.avatar), 4000) INTO target, shot
          FROM identity.users u WHERE u.id = p_target_id;
        IF target IS NULL THEN RAISE EXCEPTION 'report_target_not_found' USING ERRCODE = '42501'; END IF;
    ELSE
        RAISE EXCEPTION 'report_kind_unknown' USING ERRCODE = '22023';
    END IF;
    IF target = me THEN RAISE EXCEPTION 'report_self' USING ERRCODE = '22023'; END IF;
    INSERT INTO chat.reports (reporter_user_id, kind, target_user_id, chat_id, message_id, reason, note, snapshot)
    VALUES (me, p_kind, target, said.chat_id, said.id, p_reason, NULLIF(btrim(p_note), ''), shot)
    ON CONFLICT (reporter_user_id, kind, (COALESCE(message_id, target_user_id))) WHERE handled_at IS NULL DO NOTHING;
END $function$;
REVOKE ALL ON FUNCTION chat.report(text, text, text, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION chat.report(text, text, text, text) TO authenticated;

-- Outcomes of my reports that I have not acknowledged.
CREATE FUNCTION chat.my_report_results() RETURNS TABLE(id uuid, kind text, target_name text, outcome text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $function$
    SELECT r.id, r.kind, u.display_name, r.outcome
      FROM chat.reports r LEFT JOIN identity.users u ON u.id = r.target_user_id
     WHERE r.reporter_user_id = (SELECT auth.uid())::text AND r.handled_at IS NOT NULL AND r.seen_at IS NULL
     ORDER BY r.handled_at, r.id
$function$;
CREATE FUNCTION chat.ack_report_results(p_ids uuid[]) RETURNS void
LANGUAGE sql SECURITY DEFINER SET search_path = '' AS $function$
    UPDATE chat.reports SET seen_at = now()
     WHERE id = ANY (p_ids) AND reporter_user_id = (SELECT auth.uid())::text AND handled_at IS NOT NULL
$function$;
REVOKE ALL ON FUNCTION chat.my_report_results(), chat.ack_report_results(uuid[]) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION chat.my_report_results(), chat.ack_report_results(uuid[]) TO authenticated;

-- The operator's list: open reports oldest first, handled ones newest first.
CREATE FUNCTION chat.console_reports(p_handled boolean DEFAULT false, p_limit integer DEFAULT 200)
RETURNS TABLE(id uuid, kind text, reason text, note text, snapshot text, created_at timestamptz,
    reporter_user_id text, reporter_name text, target_user_id text, target_name text, target_type text,
    target_owner_user_id text, target_owner_name text, chat_id text, chat_name text, message_id text,
    message_removed boolean, target_reports bigint, handled_at timestamptz, handled_by text, outcome text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $function$
    SELECT r.id, r.kind, r.reason, r.note, r.snapshot, r.created_at,
           r.reporter_user_id, reporter.display_name, r.target_user_id, target.display_name, target.type,
           owner.id, owner.display_name, r.chat_id, c.name, r.message_id,
           r.message_id IS NOT NULL AND (m.id IS NULL OR m.deleted_at IS NOT NULL OR m.retracted_at IS NOT NULL),
           (SELECT count(*) FROM chat.reports o WHERE o.target_user_id = r.target_user_id),
           r.handled_at, r.handled_by, r.outcome
      FROM chat.reports r
      LEFT JOIN identity.users reporter ON reporter.id = r.reporter_user_id
      LEFT JOIN identity.users target ON target.id = r.target_user_id
      LEFT JOIN identity.users owner ON owner.id = target.owner_user_id
      LEFT JOIN chat.chats c ON c.id = r.chat_id
      LEFT JOIN chat.messages m ON m.id = r.message_id
     WHERE (r.handled_at IS NOT NULL) = p_handled
     ORDER BY CASE WHEN p_handled THEN r.handled_at END DESC, r.created_at, r.id
     LIMIT LEAST(GREATEST(p_limit, 1), 500)
$function$;

-- Ends a report and every open one about the same thing. 'removed' deletes the message for everyone; 'banned' records
-- that the operator closed the account (done by the sign-in service, not here).
CREATE FUNCTION chat.console_handle_report(p_id uuid, p_outcome text, p_actor text) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $function$
DECLARE
    r chat.reports%ROWTYPE;
BEGIN
    SELECT * INTO r FROM chat.reports WHERE id = p_id FOR UPDATE;
    IF NOT FOUND OR r.handled_at IS NOT NULL THEN RAISE EXCEPTION 'report_not_open' USING ERRCODE = '22023'; END IF;
    IF p_outcome = 'removed' THEN
        IF r.message_id IS NULL THEN RAISE EXCEPTION 'report_has_no_message' USING ERRCODE = '22023'; END IF;
        PERFORM chat.lock_lines(ARRAY[r.chat_id]); -- @@@line-first: the line before the message row
        UPDATE chat.messages SET deleted_at = now() WHERE id = r.message_id AND deleted_at IS NULL;
    END IF;
    UPDATE chat.reports o SET handled_at = now(), handled_by = p_actor, outcome = p_outcome
     WHERE o.handled_at IS NULL AND o.kind = r.kind
       AND COALESCE(o.message_id, o.target_user_id) IS NOT DISTINCT FROM COALESCE(r.message_id, r.target_user_id);
END $function$;
REVOKE ALL ON FUNCTION chat.console_reports(boolean, integer), chat.console_handle_report(uuid, text, text)
    FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION chat.console_reports(boolean, integer), chat.console_handle_report(uuid, text, text)
    TO service_role;

-- ---------------------------------------------------------------------------------------------------- IP region

CREATE TABLE identity.ip_regions (
    start_ip inet PRIMARY KEY,
    end_ip inet NOT NULL,
    region text NOT NULL,
    CONSTRAINT ip_regions_range_check CHECK (family(start_ip) = family(end_ip) AND start_ip <= end_ip)
);
ALTER TABLE identity.ip_regions ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON identity.ip_regions FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE, TRUNCATE ON identity.ip_regions TO service_role;

-- A province, or a country abroad; null when unknown. Only app sessions count (their browser agent string): a server
-- or script signed in to the account does not move it.
CREATE FUNCTION identity.ip_region_of(p_user_id text) RETURNS text
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $function$
DECLARE address inet; found_region text;
BEGIN
    IF p_user_id !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
       OR NOT EXISTS (SELECT 1 FROM identity.ip_regions) THEN RETURN NULL; END IF;
    SELECT s.ip INTO address FROM auth.sessions s
     WHERE s.user_id = p_user_id::uuid AND s.ip IS NOT NULL AND s.user_agent LIKE 'Mozilla/%'
     ORDER BY COALESCE(s.refreshed_at AT TIME ZONE 'UTC', s.created_at) DESC LIMIT 1;
    SELECT CASE WHEN address <= r.end_ip THEN r.region END INTO found_region FROM identity.ip_regions r
     WHERE r.start_ip <= address ORDER BY r.start_ip DESC LIMIT 1;
    RETURN found_region;
END $function$;
REVOKE ALL ON FUNCTION identity.ip_region_of(text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION identity.ip_region_of(text) TO authenticated;

-- ---------------------------------------------------------------------------------------------------- row security

-- @@@blocked-in-rls - the policy passes the caller as a sub-select, which keeps the planner from inlining
-- chat.whisper_visible_to and costs a function call a row. So it asks the whisper half per row and the blocked list once.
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
                AND chat.whisper_admits(is_whisper, sender_user_id, to_user_ids, (SELECT auth.uid()::text))
                AND NOT COALESCE(sender_user_id = ANY ((SELECT chat_private.caller_blocked_senders())::text[]), false));
            EXIT;
        EXCEPTION WHEN lock_not_available THEN
            IF pg_catalog.clock_timestamp() >= give_up THEN RAISE; END IF;
        END;
        PERFORM pg_catalog.pg_sleep(0.03);
    END LOOP;
END $policy$;
SET LOCAL lock_timeout = '5s';
