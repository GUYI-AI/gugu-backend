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

-- provision_taskpage_agent names the deferrable constraints it checks early; the dropped one leaves that list.
CREATE OR REPLACE FUNCTION identity.provision_taskpage_agent(p_agent_id uuid, p_display_name text, p_name_mode text, p_agent_type text, p_device_id text, p_local_path text, p_group_chat_id text, p_new_group_id text, p_group_name text, p_name_serial_base text) RETURNS TABLE(agent_id uuid, display_name text, group_chat_id text, group_created boolean, prior_group_state text)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'identity', 'chat', 'public', 'pg_catalog'
    AS $_$
DECLARE
    v_owner      TEXT := (SELECT auth.uid()::text);
    v_name       TEXT := btrim(coalesce(p_display_name, ''));
    v_parts      TEXT[];
    v_base       TEXT;
    v_serial     INTEGER;
    v_name_clash BOOLEAN;
    v_minted     RECORD;
    v_prior      TEXT := 'none';
    v_group      TEXT := '';
    v_created    BOOLEAN := false;
    v_status     TEXT;
    v_target     TEXT;
    v_kind       TEXT;
    v_denial     TEXT;
BEGIN
  IF EXISTS (SELECT 1 FROM identity.users u WHERE u.id=p_agent_id::text AND u.removed_at IS NOT NULL) THEN RAISE EXCEPTION 'identity_removed: restoring requires a new identity' USING ERRCODE = '55000'; END IF;
    IF v_owner IS NULL THEN
        RAISE EXCEPTION 'provision_taskpage_agent requires authenticated session';
    END IF;
    IF v_name = '' THEN
        RAISE EXCEPTION 'p_display_name is required';
    END IF;
    IF p_name_mode NOT IN ('serial', 'explicit') THEN
        RAISE EXCEPTION 'p_name_mode must be serial or explicit, got %', p_name_mode;
    END IF;

    -- 幂等:这个 id 已经铸过就直接沿用。客户端拿着本机预生成的 id 先把会话起起来,这一发在后台跑 ——
    -- 网络抖一下重发、或两条腿各发了一次,都会带着同一个 id 到这里。❌ 第二发失败:那等于让一次重试
    -- 把已经在用的身份判死。名字与群按已存在的事实回答,不重算,❌ 也不再占一个新号。
    IF EXISTS (
        SELECT 1 FROM identity.users u
        WHERE u.id = p_agent_id::text AND u.type = 'agent' AND u.owner_user_id = v_owner
    ) THEN
        SELECT u.id::uuid AS id, u.display_name INTO v_minted
        FROM identity.users u WHERE u.id = p_agent_id::text;
        v_name := v_minted.display_name;
        -- The host knows this is a linked task. Only attest an existing, exact harness placeholder;
        -- a high-water counter cannot recover a renamed agent's individual historical number.
        v_parts := regexp_match(v_name, '^(.*\S)\s+(\d{1,9})$');
        IF p_name_mode = 'serial' AND NULLIF(btrim(p_name_serial_base), '') = v_parts[1] THEN
            UPDATE identity.users SET name_serial = v_parts[2]::integer
            WHERE id = v_minted.id::text AND name_serial IS NULL;
        END IF;
    ELSE
        -- A supplied harness base opts into task-name metadata. Without it, preserve the old
        -- nine-argument explicit-name collision contract, using this same allocator and lock.
        v_parts := regexp_match(v_name, '^(.*\S)\s+(\d{1,9})$');
        v_base := COALESCE(NULLIF(btrim(p_name_serial_base), ''), v_parts[1], v_name);
        PERFORM pg_advisory_xact_lock(hashtextextended(v_owner || '/' || v_base, 6396));
        -- Every new task identity uses the same counter. Keep legacy collision naming.
        SELECT EXISTS (
            SELECT 1 FROM identity.users u
            WHERE u.type = 'agent' AND u.owner_user_id = v_owner AND u.display_name = v_name
        ) INTO v_name_clash;
        v_serial := CASE WHEN p_name_mode = 'explicit' AND (NULLIF(btrim(p_name_serial_base), '') IS NOT NULL OR NOT v_name_clash)
            THEN 1 ELSE COALESCE(v_parts[2]::INTEGER, CASE WHEN p_name_mode = 'serial' THEN 1 ELSE 2 END) END;
        IF p_name_mode = 'explicit' AND NULLIF(btrim(p_name_serial_base), '') IS NULL
            AND NOT v_name_clash AND v_parts[2]::integer > 0 THEN
            -- An old host already issued this numbered name offline. Attest that number;
            -- the existing users trigger records it without consuming another counter value.
            v_serial := v_parts[2]::integer;
        ELSE
            -- 原子占号:起号 = GREATEST(这个前缀用过的最大号 + 1, 候选号)。
            INSERT INTO identity.agent_name_serials AS s (owner_user_id, base, high_water)
            VALUES (v_owner, v_base, v_serial)
            ON CONFLICT (owner_user_id, base) DO UPDATE
                SET high_water = GREATEST(s.high_water + 1, EXCLUDED.high_water), updated_at = now()
            RETURNING s.high_water INTO v_serial;
        END IF;
        IF p_name_mode = 'serial' OR (NULLIF(btrim(p_name_serial_base), '') IS NULL AND v_name_clash) THEN
            -- Only the new explicit task API permits duplicate chosen names.
            WHILE EXISTS (
                SELECT 1 FROM identity.users u
                WHERE u.type = 'agent' AND u.owner_user_id = v_owner AND u.display_name = v_base || ' ' || v_serial
            ) LOOP
                v_serial := v_serial + 1;
            END LOOP;
            v_name := v_base || ' ' || v_serial;
        END IF;

        -- 开户:走同一个 create_owned_agent(设备归属校验、agent_create_device_id、users 回填都在它里面)。
        -- 写出来的名字由 users 上的触发器记进 agent_name_serials。
        SELECT * INTO v_minted FROM identity.create_owned_agent(
            v_name, NULL, p_agent_type, p_device_id, p_local_path, NULL, true, NULL, p_agent_id
        );
        UPDATE identity.users SET name_serial = v_serial WHERE id = v_minted.id::text;
    END IF;

    -- 项目 = 群。
    IF p_group_name IS NOT NULL THEN
      BEGIN
        IF p_group_chat_id IS NULL OR p_group_chat_id = '' THEN
            RAISE EXCEPTION 'p_group_chat_id is required when p_group_name is given';
        END IF;
        SELECT c.status, c.kind INTO v_status, v_kind FROM chat.chats c WHERE c.id = p_group_chat_id;
        IF NOT FOUND THEN
            v_prior := 'missing';
            v_target := p_group_chat_id;
        ELSIF v_kind <> 'group' OR NOT chat.is_chat_member(p_group_chat_id, v_owner) THEN
            -- 安全:映射里递上来的 id 不是调用者自己所在的群(别人的群 / 私聊 / 话题)⇒ ❌ 不往里塞 agent。
            -- 外来映射另建项目群；自己的归档群必须由用户显式恢复，不替换映射。
            v_prior := 'foreign';
            IF p_new_group_id IS NULL OR p_new_group_id = '' THEN
                RAISE EXCEPTION 'p_new_group_id is required when the mapped project group is not the caller''s group';
            END IF;
            v_target := p_new_group_id;
        ELSIF v_status = 'archived' THEN
            v_target := p_group_chat_id;
            v_denial := 'group_archived';
            RAISE EXCEPTION 'provision_taskpage_agent: project group % requires explicit restoration', v_target
                USING ERRCODE = '55000';
        ELSE
            v_prior := 'active';
            v_target := p_group_chat_id;
        END IF;

        IF v_prior = 'active' THEN
            -- 与客户端直插(RLS)同一道「能否加此人」:上限、agent 审批、成员邀请开关。
            -- 串行化同一群的并发加人(与 add_group_agent 同一把群行锁),再判上限。
            PERFORM chat.lock_lines(ARRAY[v_target]); -- @@@line-first: the line before the chats row (gugu-dev#2284)
            PERFORM 1 FROM chat.chats WHERE id = v_target FOR UPDATE;
            v_denial := chat.group_add_denial(v_target, v_minted.id::text, v_owner);
            IF v_denial = 'agent_join_requires_manager' THEN
                -- 群开了「Agent 加入需审批」而调用者不是管理员:进审批队列,这次不入群(会话照常起)。
                PERFORM chat.queue_agent_join_request(v_target, v_minted.id::text, v_owner, NULL);
                v_prior := 'pending_approval';
            ELSIF v_denial IS NOT NULL THEN
                RAISE EXCEPTION 'provision_taskpage_agent: cannot add agent to project group %: %', v_target, v_denial;
            ELSE
                PERFORM chat.insert_group_member(v_target, v_minted.id::text, 'active', false);
            END IF;
        ELSE
            BEGIN
                PERFORM chat.create_gugu_group(v_target, p_group_name, v_owner, '[]'::jsonb, NULL, NULL);
                PERFORM chat.insert_group_member(v_target, v_minted.id::text, 'active', false);
                v_created := true;
            EXCEPTION WHEN unique_violation THEN
                -- 背靠背的另一条会话刚用同一个预生成 id 把群建出来了 ⇒ 改加座位。
                -- 串行化同一群的并发加人(与 add_group_agent 同一把群行锁),再判上限。
            PERFORM chat.lock_lines(ARRAY[v_target]); -- @@@line-first: the line before the chats row (gugu-dev#2284)
            PERFORM 1 FROM chat.chats WHERE id = v_target FOR UPDATE;
            v_denial := chat.group_add_denial(v_target, v_minted.id::text, v_owner);
                IF v_denial IS NOT NULL THEN
                    RAISE EXCEPTION 'provision_taskpage_agent: cannot add agent to project group %: %', v_target, v_denial;
                END IF;
                PERFORM chat.insert_group_member(v_target, v_minted.id::text, 'active', false);
                v_prior := 'active';
            END;
        END IF;
        v_group := CASE WHEN v_prior = 'pending_approval' THEN '' ELSE v_target END;
        -- Every deferrable constraint except the revision flush (ALL would run chat.flush_user_revisions here and take
        -- revision heads mid-transaction). A new deferrable constraint belongs in this list.
        SET CONSTRAINTS chat.chats_membership_invariants_trg, chat.chats_status_invariants_trg, chat.files_replace_deadline,
            chat.message_agent_sends_message_id_fkey,
            identity.gugu_devices_user_id_fkey IMMEDIATE;
      EXCEPTION WHEN OTHERS THEN
        RAISE WARNING 'provision_taskpage_agent: project group enrollment failed for agent % in group % [%]: %', v_minted.id, v_target, SQLSTATE, SQLERRM;
        v_group := '';
        v_created := false;
        v_prior := 'join_failed:' || COALESCE(v_denial, SQLSTATE);
      END;
    END IF;

    RETURN QUERY SELECT v_minted.id, v_name, v_group, v_created, v_prior;
END;
$_$;
-- Replacing it dropped this grant (gg_revoke_public_execute_on_functions).
GRANT ALL ON FUNCTION identity.provision_taskpage_agent(p_agent_id uuid, p_display_name text, p_name_mode text, p_agent_type text, p_device_id text, p_local_path text, p_group_chat_id text, p_new_group_id text, p_group_name text, p_name_serial_base text) TO authenticated;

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
