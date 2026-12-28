-- Rollback of 20261226183400_removed_agent_names_free.sql: a removed agent's name counts as taken again.
BEGIN;
SET LOCAL lock_timeout = '5s';
SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('gugu:foundation-install:v1', 0));
DO $order$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM gugu_install.releases WHERE version = '20261226183400_removed_agent_names_free')
       OR EXISTS (SELECT 1 FROM gugu_install.releases WHERE version <> 'foundation-v1' AND version > '20261226183400_removed_agent_names_free') THEN
        RAISE EXCEPTION '20261226183400_removed_agent_names_free rollback requires its release and no later release';
    END IF;
END $order$;

CREATE OR REPLACE FUNCTION identity.provision_taskpage_agent(p_agent_id uuid, p_display_name text, p_name_mode text, p_agent_type text, p_device_id text, p_local_path text, p_group_chat_id text, p_new_group_id text, p_group_name text, p_name_serial_base text)
 RETURNS TABLE(agent_id uuid, display_name text, group_chat_id text, group_created boolean, prior_group_state text)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'identity', 'chat', 'public', 'pg_catalog'
AS $function$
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

    -- @@@line-first - the computer and the line of the group it goes into, as a message to an agent takes them, before the
    -- rows of its owner that a new agent writes (its number, what an extension counts per owner). Only a group the caller is
    -- in, or an id no chat has yet: the line of any other chat is not theirs to hold.
    PERFORM 1 FROM identity.gugu_devices d WHERE d.device_id = p_device_id AND d.user_id = v_owner::uuid FOR KEY SHARE;
    IF p_group_name IS NOT NULL THEN
        PERFORM chat.lock_lines(ARRAY(SELECT asked.id FROM unnest(ARRAY[p_group_chat_id, p_new_group_id]) AS asked(id)
            WHERE asked.id <> '' AND (chat.is_chat_member(asked.id, v_owner) OR NOT EXISTS (SELECT 1 FROM chat.chats c WHERE c.id = asked.id))));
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
            -- No serial was allocated: this agent existed before the call.
            IF v_serial IS NULL AND COALESCE(v_denial, 'agent_join_requires_manager') = 'agent_join_requires_manager' THEN
                PERFORM chat.require_invite_policy(v_target, v_owner, ARRAY[v_minted.id::text], false);
            END IF;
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
            -- No serial was allocated: this agent existed before the call.
            IF v_serial IS NULL AND COALESCE(v_denial, 'agent_join_requires_manager') = 'agent_join_requires_manager' THEN
                PERFORM chat.require_invite_policy(v_target, v_owner, ARRAY[v_minted.id::text], false);
            END IF;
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
      EXCEPTION
      WHEN deadlock_detected OR serialization_failure OR lock_not_available THEN
        -- The database gave up on this attempt, not on the group: the whole call is undone and can be made again.
        RAISE;
      WHEN OTHERS THEN
        RAISE WARNING 'provision_taskpage_agent: project group enrollment failed for agent % in group % [%]: %', v_minted.id, v_target, SQLSTATE, SQLERRM;
        v_group := '';
        v_created := false;
        v_prior := 'join_failed:' || COALESCE(v_denial, SQLSTATE);
      END;
    END IF;

    RETURN QUERY SELECT v_minted.id, v_name, v_group, v_created, v_prior;
END;
$function$;

-- Replacing a function closes it to clients (gg_revoke_public_execute_on_functions); the grant is given back.
GRANT EXECUTE ON FUNCTION identity.provision_taskpage_agent(uuid, text, text, text, text, text, text, text, text, text) TO authenticated;

DELETE FROM gugu_install.releases WHERE version = '20261226183400_removed_agent_names_free';
COMMIT;
