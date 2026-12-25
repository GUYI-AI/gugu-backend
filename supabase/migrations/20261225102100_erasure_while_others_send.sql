-- Others can keep sending while an account is erased.
--
-- Erasure locked conversations first and their lines, its devices and the messages it rewrites later, the reverse of what a
-- send or an edit holds: with someone sending to the account's agents, one side or the other was ended by the deadlock
-- detector. Erasure now takes the devices, those messages, the seats and the lines before any conversation.
--
-- That left one lock no order can fix: a send that queues a command for an agent checked, at its commit, the foreign key
-- from the command to the owner's auth.users row, which the erasure holds from its first moment. The key is redundant (a
-- command goes with its device, and the device belongs to the account) and is dropped.
--
-- Also: a seat that left a roster because its identity was erased carried type null, which clients refuse.
--
-- Rollback: ops/rollback-erasure-while-others-send.sql.
SET LOCAL lock_timeout = '5s';

-- Brief exclusive locks on the commands table and auth.users; the release fails as a whole if they cannot be had.
ALTER TABLE identity.gugu_device_commands DROP CONSTRAINT gugu_device_commands_user_id_fkey;

CREATE OR REPLACE FUNCTION identity.erase_human_account(p_user_id text, p_auth_email text) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $$
DECLARE
    delete_user_ids TEXT[];
    affected_chat_id TEXT;
    locked_chat_ids TEXT[];
    affected_chat_kind TEXT;
    affected_chat_status TEXT;
    current_owner_id TEXT;
    new_owner_id TEXT;
    remaining_member_count INTEGER;
    deleted_human_count INTEGER;
    rooms TEXT[];
BEGIN
    IF NULLIF(p_user_id, '') IS NULL THEN
        RAISE EXCEPTION 'human account id is required';
    END IF;
    PERFORM pg_advisory_xact_lock(hashtextextended('identity:erase-human:' || p_user_id, 0));
    IF NOT EXISTS (SELECT 1 FROM identity.users WHERE id = p_user_id AND type = 'human') THEN
        RAISE EXCEPTION 'auth deletion has no matching human identity for %', p_user_id;
    END IF;

    SELECT array_agg(id ORDER BY CASE WHEN id = p_user_id THEN 0 ELSE 1 END, id)
    INTO delete_user_ids
    FROM identity.users
    WHERE id = p_user_id OR (type = 'agent' AND owner_user_id = p_user_id);

    INSERT INTO identity.account_lifecycle_context (
        transaction_id, operation, subject_user_id, delete_user_ids
    ) VALUES (
        pg_current_xact_id(), 'privacy_erasure', p_user_id, delete_user_ids
    );

    PERFORM identity.enqueue_account_audit_redaction(delete_user_ids,p_auth_email);

    -- @@@erasure-lock-order - others keep using these conversations while this runs. A send to one of these agents holds
    -- the agent's device and then the conversation's line; an edit holds its message's row and a read mark its seat, and
    -- then the line. The same order here, before any conversation is locked: the devices, the messages rewritten below, the
    -- seats of every room this locks (their topics too), the lines.
    PERFORM 1 FROM identity.gugu_devices
    WHERE user_id = p_user_id::uuid
    ORDER BY device_id FOR UPDATE;
    PERFORM 1 FROM chat.messages m
    WHERE m.to_user_ids && delete_user_ids OR m.deleted_for_user_ids ?| delete_user_ids
    ORDER BY m.id FOR NO KEY UPDATE;
    WITH affected AS (
        SELECT cm.chat_id AS id FROM chat.chat_members cm WHERE cm.user_id = ANY(delete_user_ids)
        UNION SELECT c.id FROM chat.chats c WHERE c.creator_user_id = ANY(delete_user_ids)
    ), roots AS (
        SELECT DISTINCT COALESCE(c.source_chat_id, c.id) AS id FROM affected a JOIN chat.chats c ON c.id = a.id
    )
    SELECT array_agg(r.id) INTO rooms FROM (
        SELECT id FROM roots
        UNION SELECT t.id FROM roots JOIN chat.chats t ON t.source_chat_id = roots.id AND t.kind = 'topic'
    ) r;
    PERFORM 1 FROM chat.chat_members cm
    WHERE cm.chat_id = ANY(rooms)
    ORDER BY cm.chat_id, cm.user_id FOR NO KEY UPDATE;
    PERFORM chat.lock_lines(rooms);

    SELECT COALESCE(array_agg(DISTINCT cm.chat_id ORDER BY cm.chat_id),ARRAY[]::text[])
    INTO locked_chat_ids FROM chat.live_identity_members cm JOIN chat.chats c ON c.id=cm.chat_id
    WHERE cm.user_id=ANY(delete_user_ids);
    PERFORM identity.erase_self_only_conversations(delete_user_ids);

    PERFORM 1 FROM chat.chats c WHERE c.id=ANY(locked_chat_ids) ORDER BY c.id FOR UPDATE;
    PERFORM 1 FROM chat.chat_members cm WHERE cm.chat_id=ANY(locked_chat_ids)
    ORDER BY cm.chat_id,cm.user_id FOR UPDATE;

    FOREACH affected_chat_id IN ARRAY locked_chat_ids
    LOOP
        SELECT kind, status INTO affected_chat_kind, affected_chat_status
        FROM chat.chats WHERE id = affected_chat_id FOR UPDATE;
        PERFORM 1 FROM chat.active_members
        WHERE chat_id = affected_chat_id ORDER BY user_id FOR UPDATE;

        IF affected_chat_kind = 'dm' THEN
            UPDATE chat.chats c
            SET name = '已注销用户', updated_at = now()
            WHERE c.id = affected_chat_id
              AND EXISTS (
                  SELECT 1 FROM chat.live_identity_members live_peer
                  WHERE live_peer.chat_id = c.id
                    AND NOT (live_peer.user_id = ANY(delete_user_ids))
              );
            CONTINUE;
        END IF;
        IF affected_chat_kind <> 'group' THEN
            CONTINUE;
        END IF;

        SELECT user_id INTO current_owner_id
        FROM chat.active_members
        WHERE chat_id = affected_chat_id AND role = 'owner'
        ORDER BY user_id LIMIT 1;
        SELECT count(*) INTO remaining_member_count
        FROM chat.active_members
        WHERE chat_id = affected_chat_id AND NOT (user_id = ANY(delete_user_ids));

        IF affected_chat_status <> 'archived'
           AND current_owner_id = ANY(delete_user_ids) THEN
            SELECT cm.user_id INTO new_owner_id
            FROM chat.active_members cm
            JOIN identity.users u ON u.id = cm.user_id AND u.type = 'human'
            WHERE cm.chat_id = affected_chat_id
              AND NOT (cm.user_id = ANY(delete_user_ids))
            ORDER BY CASE WHEN cm.role = 'admin' THEN 0 ELSE 1 END, cm.joined_at, cm.user_id
            LIMIT 1;

            IF new_owner_id IS NULL THEN
                UPDATE chat.chat_members SET role = 'member', updated_at = now()
                WHERE chat_id = affected_chat_id AND role = 'owner';
                UPDATE chat.chats
                SET status = 'archived', creator_user_id = NULL, updated_at = now()
                WHERE id = affected_chat_id;
            ELSE
                UPDATE chat.chat_members SET role = 'owner', updated_at = now()
                WHERE chat_id = affected_chat_id AND user_id = new_owner_id;
                UPDATE chat.chat_members SET role = 'member', updated_at = now()
                WHERE chat_id = affected_chat_id AND role = 'owner' AND user_id <> new_owner_id;
                UPDATE chat.chats SET creator_user_id = new_owner_id, updated_at = now()
                WHERE id = affected_chat_id;
            END IF;
        END IF;

        IF remaining_member_count < 2 THEN
            UPDATE chat.chats SET status = 'archived', updated_at = now()
            WHERE id = affected_chat_id AND status = 'active';
        END IF;
    END LOOP;

    -- Keep the established chat -> command -> identity lock order (this account's devices are already held).
    -- The indexed JSON projection is equivalent to the old reference clauses;
    -- owner scope remains the human UUID, independently of owned-agent IDs.
    PERFORM 1 FROM identity.gugu_device_commands c
    WHERE c.user_id=p_user_id::uuid
       OR identity.command_erasure_references_v1(c.type,c.payload) && delete_user_ids
    ORDER BY c.id FOR UPDATE;
    DELETE FROM identity.gugu_device_commands c
    WHERE (c.user_id=p_user_id::uuid
           OR identity.command_erasure_references_v1(c.type,c.payload) && delete_user_ids)
      AND (c.user_id = p_user_id::uuid
        OR c.payload->>'agent_user_id' = ANY(delete_user_ids)
        OR (c.type IN ('agent.deliver', 'agent.wake')
            AND c.payload->>'sender_user_id' = ANY(delete_user_ids)));
    UPDATE identity.gugu_device_commands c
    SET payload = (c.payload - 'reply_to_sender_user_id')
                  || jsonb_build_object('reply_to_sender_name', '已注销用户')
    WHERE identity.command_erasure_references_v1(c.type,c.payload) && delete_user_ids
      AND c.payload->>'reply_to_sender_user_id' = ANY(delete_user_ids);
    UPDATE identity.gugu_device_commands c
    SET payload = jsonb_set(c.payload, '{to_user_ids}', COALESCE((
            SELECT jsonb_agg(recipient.value ORDER BY recipient.ordinality)
            FROM jsonb_array_elements_text(c.payload->'to_user_ids')
                 WITH ORDINALITY AS recipient(value, ordinality)
            WHERE recipient.value = '*'
               OR NOT (recipient.value = ANY(delete_user_ids))
        ), '[]'::jsonb), true)
    WHERE identity.command_erasure_references_v1(c.type,c.payload) && delete_user_ids
      AND jsonb_typeof(c.payload->'to_user_ids') = 'array'
      AND EXISTS (
          SELECT 1 FROM jsonb_array_elements_text(c.payload->'to_user_ids') AS recipient(value)
          WHERE recipient.value = ANY(delete_user_ids)
      );

    DELETE FROM chat.message_deliveries d
    WHERE d.device_id IN (
        SELECT 'gugu-agent:' || deleted_agent.id
        FROM unnest(delete_user_ids) AS deleted_agent(id)
        WHERE deleted_agent.id <> p_user_id
    );

    PERFORM 1 FROM identity.users
    WHERE id = ANY(delete_user_ids)
    ORDER BY id FOR UPDATE;
    DELETE FROM auth.flow_state WHERE user_id = p_user_id::uuid;

    UPDATE chat.messages m
    SET to_user_ids = ARRAY(
            SELECT recipient_id FROM unnest(m.to_user_ids) AS recipient_id
            WHERE NOT (recipient_id = ANY(delete_user_ids))
        )
    WHERE m.to_user_ids && delete_user_ids;
    UPDATE chat.messages m
    SET deleted_for_user_ids = m.deleted_for_user_ids - delete_user_ids
    WHERE m.deleted_for_user_ids ?| delete_user_ids;
    UPDATE chat.gugu_decision_events e
    SET user_task_decisions = e.user_task_decisions - delete_user_ids,
        user_resource_states = e.user_resource_states - delete_user_ids,
        user_rationales = e.user_rationales - delete_user_ids,
        created_by_user_id = CASE
            WHEN e.created_by_user_id = ANY(delete_user_ids) THEN NULL ELSE e.created_by_user_id
        END
    WHERE e.user_task_decisions ?| delete_user_ids
       OR e.user_resource_states ?| delete_user_ids
       OR e.user_rationales ?| delete_user_ids
       OR e.created_by_user_id = ANY(delete_user_ids);
    UPDATE identity.agent_lifecycle_tombstones t
    SET presence_viewer_user_ids = ARRAY(
            SELECT viewer_id FROM unnest(t.presence_viewer_user_ids) AS viewer_id
            WHERE NOT (viewer_id = ANY(delete_user_ids))
        ),
        contact_viewer_user_ids = ARRAY(
            SELECT viewer_id FROM unnest(t.contact_viewer_user_ids) AS viewer_id
            WHERE NOT (viewer_id = ANY(delete_user_ids))
        )
    WHERE NOT (t.owner_user_id = ANY(delete_user_ids))
      AND (t.presence_viewer_user_ids && delete_user_ids
           OR t.contact_viewer_user_ids && delete_user_ids);

    -- Product-visible object erasure is part of this database transaction. Surviving content keeps
    -- its object metadata, but ownership is cleared so a path prefix is never mistaken for authority.
    PERFORM 1 FROM storage.objects o
    WHERE (o.owner::text = ANY(delete_user_ids))
       OR (o.owner_id = ANY(delete_user_ids))
       OR (o.bucket_id = 'avatars' AND split_part(o.name, '.', 1) = ANY(delete_user_ids))
       OR (o.bucket_id = 'chat-media' AND (storage.foldername(o.name))[1] = ANY(delete_user_ids))
       OR (o.bucket_id = 'workspace' AND (storage.foldername(o.name))[2] = ANY(delete_user_ids))
    ORDER BY o.id FOR UPDATE;

    WITH owned AS MATERIALIZED (
        SELECT o.id,o.bucket_id,o.name FROM storage.objects o
        WHERE (o.owner::text = ANY(delete_user_ids)
            OR o.owner_id = ANY(delete_user_ids)
            OR (o.bucket_id = 'avatars' AND split_part(o.name, '.', 1) = ANY(delete_user_ids))
            OR (o.bucket_id = 'chat-media' AND (storage.foldername(o.name))[1] = ANY(delete_user_ids))
            OR (o.bucket_id = 'workspace' AND (storage.foldername(o.name))[2] = ANY(delete_user_ids)))
    )
    UPDATE storage.objects o SET owner=NULL,owner_id=NULL
    FROM owned
    WHERE o.id=owned.id AND identity.storage_object_is_referenced(owned.bucket_id,owned.name);

    -- Unreferenced objects of the erased identities go to the one collector, like any other lost reference.
    PERFORM chat.file_blob_enqueue(chat.file_blob_for_object(owned.bucket_id,owned.name))
    FROM (
    WITH owned AS MATERIALIZED (
        SELECT o.id,o.bucket_id,o.name FROM storage.objects o
        WHERE (o.owner::text = ANY(delete_user_ids)
            OR o.owner_id = ANY(delete_user_ids)
            OR (o.bucket_id = 'avatars' AND split_part(o.name, '.', 1) = ANY(delete_user_ids))
            OR (o.bucket_id = 'chat-media' AND (storage.foldername(o.name))[1] = ANY(delete_user_ids))
            OR (o.bucket_id = 'workspace' AND (storage.foldername(o.name))[2] = ANY(delete_user_ids)))
    )
        SELECT bucket_id,name FROM owned
    ) owned
    WHERE NOT identity.storage_object_is_referenced(owned.bucket_id,owned.name);

    DELETE FROM identity.users WHERE id = p_user_id AND type = 'human';
    GET DIAGNOSTICS deleted_human_count = ROW_COUNT;
    IF deleted_human_count <> 1 THEN
        RAISE EXCEPTION 'human identity erasure affected % rows for %', deleted_human_count, p_user_id;
    END IF;
    DELETE FROM identity.gugu_devices WHERE user_id = p_user_id::uuid;

    IF EXISTS (SELECT 1 FROM identity.users WHERE id = ANY(delete_user_ids)) THEN
        RAISE EXCEPTION 'identity erasure left live rows for %', p_user_id;
    END IF;
    PERFORM identity.erase_account_references(delete_user_ids);
    DELETE FROM identity.account_lifecycle_context
    WHERE transaction_id = pg_current_xact_id()
      AND operation = 'privacy_erasure'
      AND subject_user_id = p_user_id;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'account lifecycle context disappeared before completion';
    END IF;
END;
$$;

CREATE OR REPLACE FUNCTION chat_private.roster_seats(p_noted text, p_chat_id text) RETURNS jsonb
    LANGUAGE sql STABLE
    SET search_path TO ''
    AS $$
    WITH touched AS (
        SELECT split_part(x, '|', 3) AS user_id, split_part(x, '|', 4) = '1' AS was
          FROM unnest(string_to_array(trim(both ',' from p_noted), ',')) x
         WHERE split_part(x, '|', 1) = 'seat' AND split_part(x, '|', 2) = p_chat_id
    )
    SELECT CASE WHEN EXISTS (SELECT 1 FROM touched WHERE user_id = '*') THEN '{}'::jsonb
        ELSE jsonb_build_object('seats', COALESCE((
            SELECT jsonb_agg(CASE WHEN am.user_id IS NULL
                                  THEN jsonb_build_object('user_id', t.user_id, 'type', COALESCE(u.type, 'human'), 'left', true)
                                  ELSE jsonb_build_object('user_id', t.user_id, 'type', u.type, 'left', false,
                                      -- The role as chat.list_rosters gives it: in a topic, the member's role in its source group.
                                      'role', CASE WHEN c.kind = 'topic' THEN CASE WHEN src.kind = 'group' THEN COALESCE(src_seat.role, 'member') ELSE 'member' END
                                                   ELSE am.role END,
                                      'listen_mode', am.listen_mode, 'last_read_seq', am.last_read_seq, 'joined_seq', cm.joined_seq)
                                       -- A seat new to the roster brings where list_rosters orders it (joined_at, then user_id) and
                                       -- the identity a reader draws it with: list_rosters' people[] cell without id and type
                                       -- (identity rows are readable by every signed-in user).
                                       -- Came in: not in the roster before the transaction, or its row inserted by this transaction
                                       -- (joined_at is the inserting transaction's now(): left and joined again is a new seat).
                                       || CASE WHEN t.was AND cm.joined_at <> now() THEN '{}'::jsonb ELSE jsonb_build_object('joined_at', cm.joined_at, 'person', jsonb_strip_nulls(jsonb_build_object(
                                              'display_name', u.display_name, 'avatar', u.avatar, 'owner_user_id', u.owner_user_id,
                                              'created_at', u.created_at, 'removed_at', u.removed_at, 'gugu_number', u.gugu_number))) END END
                             ORDER BY t.user_id)
              FROM touched t
              JOIN chat.chats c ON c.id = p_chat_id
              LEFT JOIN chat.chats src ON c.kind = 'topic' AND src.id = c.source_chat_id
              LEFT JOIN chat.active_members am ON am.chat_id = p_chat_id AND am.user_id = t.user_id
              LEFT JOIN chat.active_members src_seat ON src.kind = 'group' AND src_seat.chat_id = src.id AND src_seat.user_id = t.user_id
              LEFT JOIN chat.chat_members cm ON cm.chat_id = p_chat_id AND cm.user_id = t.user_id
              LEFT JOIN identity.users u ON u.id = t.user_id
             WHERE am.user_id IS NOT NULL OR t.was), '[]'::jsonb)) END
$$;

-- The comment on why the owner row stays locked named the dropped key.
CREATE OR REPLACE FUNCTION identity.assert_provision_owner_live(p_owner_user_id text) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'identity', 'public', 'pg_catalog'
    AS $$
BEGIN
    IF NULLIF(p_owner_user_id, '') IS NULL THEN
        RAISE EXCEPTION 'provision owner id is required';
    END IF;
    -- Lock the owner's auth.users row FOR KEY SHARE FIRST — before the advisory. account-lifecycle
    -- owner-erasure (#2051) acquires the SAME row first (its entrypoint is the auth.users DELETE, which holds
    -- that row for the whole erase txn) and only THEN takes this advisory; taking them in the same order here
    -- makes a provision txn and a concurrent erase serialize on the auth.users row instead of acquiring
    -- {row, advisory} in opposite orders. auth. is fully qualified (this helper's search_path omits it).
    PERFORM 1 FROM auth.users WHERE id = p_owner_user_id::uuid FOR KEY SHARE;
    IF NOT FOUND THEN
        -- auth owner absent (already erased) — reject BEFORE the advisory or any resource action.
        RAISE EXCEPTION 'provision owner % is not a live human account (erased or erasing)', p_owner_user_id
            USING ERRCODE = 'no_data_found';
    END IF;
    -- Same key as account-lifecycle owner-erasure (#2051): 'identity:erase-human:' || <owner>.
    PERFORM pg_advisory_xact_lock(hashtextextended('identity:erase-human:' || p_owner_user_id, 0));
    IF NOT EXISTS (SELECT 1 FROM identity.users WHERE id = p_owner_user_id AND type = 'human' AND identity.user_is_live(id)) THEN
        RAISE EXCEPTION 'provision owner % is not a live human account (erased or erasing)', p_owner_user_id
            USING ERRCODE = 'no_data_found';
    END IF;
    -- The KEY SHARE above is held through COMMIT: a concurrent erase DELETE on the row stays blocked until then.
END;
$$;
