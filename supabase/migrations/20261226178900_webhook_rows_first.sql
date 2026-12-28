-- Lock order: webhook rows come before computers, seats and lines, as identity.remove_device and identity.archive_user
-- take them. Deleting an account or a removed agent's history reaches webhook rows through their foreign keys.
CREATE OR REPLACE FUNCTION identity.handle_deleted_auth_user() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $$
DECLARE
    -- The account and its agents, as identity.erase_human_account takes them.
    v_ids text[] := ARRAY(SELECT u.id FROM identity.users u
        WHERE u.id = OLD.id::text OR (u.type = 'agent' AND u.owner_user_id = OLD.id::text));
    v_rooms text[];
BEGIN
    -- The rooms identity.erase_human_account locks, found the same way: from seats and creation, then their topics.
    WITH affected AS (
        SELECT m.chat_id AS id FROM chat.chat_members m WHERE m.user_id = ANY(v_ids)
        UNION SELECT c.id FROM chat.chats c WHERE c.creator_user_id = ANY(v_ids)
    ), roots AS (
        SELECT DISTINCT COALESCE(c.source_chat_id, c.id) AS id FROM affected a JOIN chat.chats c ON c.id = a.id
    )
    SELECT array_agg(r.id) INTO v_rooms FROM (
        SELECT id FROM roots
        UNION SELECT t.id FROM roots JOIN chat.chats t ON t.source_chat_id = roots.id AND t.kind = 'topic'
    ) r;
    -- @@@webhooks-first - their own webhooks and those of these rooms.
    PERFORM 1 FROM chat.group_webhooks w
     WHERE w.created_by = ANY(v_ids) OR w.chat_id = ANY(v_rooms)
     ORDER BY w.id FOR UPDATE;
    PERFORM identity.erase_human_account(OLD.id::text,OLD.email);
    RETURN OLD;
END;
$$;

CREATE OR REPLACE FUNCTION identity.purge_owned_agent_history(p_agent_user_ids text[]) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $$
DECLARE caller text:=auth.uid()::text; agents text[]; parties text[];
    candidates text[]; roots text[]; locked_rooms text[]:=ARRAY[]::text[];
    room record; object_row record; pointers jsonb; blobs uuid[]; blob uuid;
    removed integer:=0;
BEGIN
    IF caller IS NULL THEN RAISE EXCEPTION 'Not authenticated' USING ERRCODE='42501'; END IF;
    IF p_agent_user_ids IS NULL OR cardinality(p_agent_user_ids) NOT BETWEEN 1 AND 50
      OR array_position(p_agent_user_ids,NULL) IS NOT NULL THEN
        RAISE EXCEPTION 'Invalid agent history purge' USING ERRCODE='22023';
    END IF;
    IF NOT identity.user_is_live(caller) THEN RAISE EXCEPTION 'Identity is not active' USING ERRCODE='42501'; END IF;
    SELECT array_agg(DISTINCT a ORDER BY a) INTO agents FROM unnest(p_agent_user_ids) a;

    -- Same first lock as archive_user: each identity's liveness row, in id order.
    PERFORM 1 FROM identity.member_liveness l WHERE l.user_id=ANY(agents) ORDER BY l.user_id FOR NO KEY UPDATE;
    IF (SELECT count(*) FROM identity.users u
        WHERE u.id=ANY(agents) AND u.type='agent' AND u.owner_user_id=caller)<>cardinality(agents) THEN
        RAISE EXCEPTION 'Agent is not owned by current user' USING ERRCODE='42501';
    END IF;
    IF EXISTS(SELECT 1 FROM identity.users u WHERE u.id=ANY(agents) AND u.removed_at IS NULL) THEN
        RAISE EXCEPTION 'agent_identity_live: archive the session with identity removal first' USING ERRCODE='55000';
    END IF;
    parties:=agents||caller;

    -- Only direct conversations whose every member is the owner or one of these agents.
    SELECT array_agg(c.id),array_agg(DISTINCT COALESCE(c.source_chat_id,c.id)) INTO candidates,roots
    FROM chat.chats c
    WHERE c.kind='dm'
      AND EXISTS(SELECT 1 FROM chat.chat_members m WHERE m.chat_id=c.id AND m.user_id=ANY(agents))
      AND NOT EXISTS(SELECT 1 FROM chat.chat_members m WHERE m.chat_id=c.id AND NOT m.user_id=ANY(parties));

    IF candidates IS NOT NULL THEN
        -- @@@webhooks-first - deleting a conversation deletes its webhooks.
        PERFORM 1 FROM chat.group_webhooks w WHERE w.chat_id = ANY(candidates) ORDER BY w.id FOR UPDATE;
        -- Sources before their topics, before any membership row: a new membership/topic FK
        -- cannot pass this FOR UPDATE fence. Membership is rechecked after acquiring it.
        PERFORM chat.lock_lines(ARRAY(SELECT c.id FROM chat.chats c WHERE c.id=ANY(roots) OR (c.kind='topic' AND c.source_chat_id=ANY(roots)))); -- @@@line-first: the line before the chats row (gugu-dev#2284)
        FOR room IN SELECT c.id FROM chat.chats c
          WHERE c.id=ANY(roots) OR (c.kind='topic' AND c.source_chat_id=ANY(roots))
          ORDER BY COALESCE(c.source_chat_id,c.id),(c.source_chat_id IS NOT NULL),c.id FOR UPDATE
        LOOP locked_rooms:=array_append(locked_rooms,room.id); END LOOP;
        PERFORM 1 FROM chat.chat_members m WHERE m.chat_id=ANY(locked_rooms)
          ORDER BY m.chat_id,m.user_id FOR UPDATE;

        FOR room IN SELECT c.id FROM chat.chats c WHERE c.id=ANY(candidates) ORDER BY c.id
        LOOP
            CONTINUE WHEN EXISTS(SELECT 1 FROM chat.chat_members m
              WHERE m.chat_id=room.id AND NOT m.user_id=ANY(parties));
            -- A topic of this conversation with anyone else in it would be cascaded away from them.
            IF EXISTS(SELECT 1 FROM chat.chats t JOIN chat.chat_members m ON m.chat_id=t.id
              WHERE t.source_chat_id=room.id AND NOT m.user_id=ANY(parties)) THEN
                RAISE EXCEPTION 'A direct conversation has topic participants outside it' USING ERRCODE='55000';
            END IF;

            WITH rooms AS (SELECT room.id AS id UNION SELECT t.id FROM chat.chats t WHERE t.source_chat_id=room.id),
            objects AS (
              SELECT m.storage_bucket_id bucket_id,m.storage_object_name object_name FROM chat.messages m
                WHERE m.chat_id IN (SELECT id FROM rooms) AND m.storage_object_name IS NOT NULL
              UNION SELECT c.avatar_storage_bucket_id,c.avatar_storage_object_name FROM chat.chats c
                WHERE c.id IN (SELECT id FROM rooms) AND c.avatar_storage_object_name IS NOT NULL
              UNION SELECT g.storage_bucket_id,g.storage_object_name FROM chat.group_outputs g
                WHERE g.chat_id IN (SELECT id FROM rooms) AND g.storage_object_name IS NOT NULL
              UNION SELECT o.bucket_id,o.object_name FROM chat.file_transfer_storage o
                JOIN chat.file_transfer_storage_refs r ON r.storage_id=o.id WHERE r.chat_id IN (SELECT id FROM rooms)
            ) SELECT COALESCE(jsonb_agg(to_jsonb(objects)),'[]'::jsonb) INTO pointers FROM objects;
            WITH rooms AS (SELECT room.id AS id UNION SELECT t.id FROM chat.chats t WHERE t.source_chat_id=room.id),
            referenced AS (
              SELECT w.blob_id id FROM chat.workspace_items w WHERE w.chat_id IN (SELECT id FROM rooms)
              UNION SELECT w.preview_blob_id FROM chat.workspace_items w WHERE w.chat_id IN (SELECT id FROM rooms)
              UNION SELECT m.file_blob_id FROM chat.messages m WHERE m.chat_id IN (SELECT id FROM rooms)
              UNION SELECT b.id FROM chat.file_blobs b JOIN jsonb_to_recordset(pointers)
                AS p(bucket_id text,object_name text) ON (b.bucket_id,b.object_name)=(p.bucket_id,p.object_name)
            ) SELECT array_agg(id) FILTER(WHERE id IS NOT NULL) INTO blobs FROM referenced;

            -- Cascades remove messages, file versions/items, storage refs, topics and seats.
            DELETE FROM chat.chats WHERE id=room.id;
            removed:=removed+1;
            FOREACH blob IN ARRAY COALESCE(blobs,ARRAY[]::uuid[]) LOOP
                IF NOT chat.file_blob_in_use(blob) THEN PERFORM chat.file_blob_enqueue(blob); END IF;
            END LOOP;
            FOR object_row IN SELECT o.id,o.bucket_id,o.name FROM storage.objects o
              JOIN jsonb_to_recordset(pointers) AS p(bucket_id text,object_name text)
                ON (o.bucket_id,o.name)=(p.bucket_id,p.object_name)
              ORDER BY o.id FOR UPDATE OF o
            LOOP
                IF NOT identity.storage_object_is_referenced(object_row.bucket_id,object_row.name) THEN
                    PERFORM chat.file_blob_enqueue(chat.file_blob_for_object(object_row.bucket_id,object_row.name));
                END IF;
            END LOOP;
        END LOOP;
    END IF;

    DELETE FROM chat.message_agent_delivery_blocks WHERE agent_user_id=ANY(agents);
    DELETE FROM identity.agent_session_archive_intervals WHERE agent_user_id=ANY(agents);
    DELETE FROM identity.agent_scheduled_tasks WHERE agent_user_id=ANY(agents) AND owner_user_id=caller;
    DELETE FROM identity.agent_runtime_states WHERE agent_user_id=ANY(agents);
    DELETE FROM identity.agent_sessions WHERE agent_user_id=ANY(agents);

    RETURN jsonb_build_object('purged',to_jsonb(agents),'conversations',removed);
END $$;
-- Replacing a function takes authenticated's right to call it away (gg_revoke_public_execute_on_functions).
GRANT EXECUTE ON FUNCTION identity.purge_owned_agent_history(p_agent_user_ids text[]) TO authenticated;
