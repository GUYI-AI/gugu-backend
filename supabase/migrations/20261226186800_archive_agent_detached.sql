-- Reversible task archival. Never clear removed_at, mint a replacement, or restore seats.
-- The owner retains the DM and the existing session lifecycle owns delivery and restore.
CREATE FUNCTION identity.archive_agent_detached(
  p_agent_user_id text, p_device_id text, p_operation_id uuid, p_revision bigint,
  p_archived_at timestamptz, p_intervals jsonb
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path TO '' AS $body$
DECLARE
  caller text := auth.uid()::text;
  agent identity.users%ROWTYPE;
  room text;
  receipt jsonb;
BEGIN
  IF caller IS NULL OR identity.user_is_live(caller) IS NOT TRUE OR NOT EXISTS (
    SELECT 1 FROM identity.users u WHERE u.id = p_agent_user_id AND u.type = 'agent'
      AND u.owner_user_id = caller AND u.device_id = p_device_id AND u.removed_at IS NULL
  ) THEN RAISE EXCEPTION 'Active owned agent required' USING ERRCODE = '42501'; END IF;
  PERFORM 1 FROM identity.gugu_devices d WHERE d.device_id = p_device_id AND d.user_id = auth.uid() FOR KEY SHARE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Unregistered device' USING ERRCODE = '42501'; END IF;
  PERFORM 1 FROM chat.group_webhooks w WHERE w.created_by = p_agent_user_id AND w.deleted_at IS NULL ORDER BY w.id FOR UPDATE;
  PERFORM chat.lock_lines(ARRAY(
    SELECT m.chat_id FROM chat.live_identity_members m WHERE m.user_id = p_agent_user_id
    UNION SELECT m.chat_id FROM chat.message_agent_wakes w JOIN chat.messages m ON m.id = w.message_id
      WHERE w.agent_user_id = p_agent_user_id));
  PERFORM chat_private.lock_agents(ARRAY[p_agent_user_id]);
  SELECT * INTO agent FROM identity.users u WHERE u.id = p_agent_user_id AND u.type = 'agent'
    AND u.owner_user_id = caller AND u.device_id = p_device_id AND u.removed_at IS NULL FOR NO KEY UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Agent ownership changed' USING ERRCODE = '42501'; END IF;
  IF agent.session_lifecycle_operation_id = p_operation_id THEN
    -- The existing function checks the payload hash. Never repeat membership events or rotate a token twice.
    RETURN identity.set_agent_session_archival(p_agent_user_id,p_device_id,p_operation_id,p_revision,p_archived_at,p_intervals);
  END IF;
  IF p_archived_at IS NULL OR NOT isfinite(p_archived_at) OR p_operation_id IS NULL OR
     p_revision IS NULL OR jsonb_typeof(p_intervals) IS DISTINCT FROM 'array' OR
     jsonb_array_length(p_intervals) <> 1 OR p_intervals->0->>'restored_at' IS NOT NULL OR
     (p_intervals->0->>'archived_at')::timestamptz IS DISTINCT FROM p_archived_at OR
     (p_intervals->0->>'db_time') IS DISTINCT FROM 'archived_at' THEN
    RAISE EXCEPTION 'Expected one live archival interval' USING ERRCODE = '22023';
  END IF;
  IF p_revision <> agent.session_lifecycle_revision + 1 THEN
    RAISE EXCEPTION 'Stale session archival revision' USING ERRCODE = 'PT409';
  END IF;
  IF agent.session_archived_at IS NOT NULL THEN
    RAISE EXCEPTION 'Already archived: restore before changing group membership' USING ERRCODE = '55000';
  END IF;
  -- Remove while still active. Parent removal also handles descendant topics and group_agent_states.
  FOR room IN SELECT m.chat_id FROM chat.live_identity_members m JOIN chat.chats c ON c.id = m.chat_id
    WHERE m.user_id = agent.id AND c.kind IN ('group','topic') ORDER BY c.kind, m.chat_id
  LOOP
    IF EXISTS (SELECT 1 FROM chat.live_identity_members WHERE chat_id = room AND user_id = agent.id) THEN
      PERFORM chat.remove_group_member_as(room, agent.id, caller);
    END IF;
  END LOOP;
  UPDATE chat.chat_members m SET conversation_deleted_at = clock_timestamp()
    FROM chat.chats c WHERE c.id = m.chat_id AND c.kind = 'dm' AND m.user_id <> agent.id AND m.conversation_deleted_at IS NULL
      AND EXISTS (SELECT 1 FROM chat.live_identity_members a WHERE a.chat_id=c.id AND a.user_id=agent.id)
      AND NOT EXISTS (SELECT 1 FROM chat.live_identity_members o WHERE o.chat_id=c.id AND o.user_id=caller);
  DELETE FROM identity.friendships WHERE user_a_id=agent.id OR user_b_id=agent.id;
  UPDATE identity.friend_requests SET status='rejected', updated_at=now()
    WHERE status='pending' AND agent.id IN (sender_id,receiver_id);
  UPDATE chat.group_invitations SET status='rejected', updated_at=now()
    WHERE status='pending' AND agent.id IN (inviter_user_id,invitee_user_id,decision_user_id);
  UPDATE chat.group_join_requests SET status='rejected', updated_at=now()
    WHERE status='pending' AND agent.id IN (requester_user_id,requested_by_user_id);
  DELETE FROM identity.app_agent_bindings WHERE agent_user_id=agent.id;
  DELETE FROM identity.agent_scheduled_tasks WHERE agent_user_id=agent.id;
  PERFORM chat_private.drop_agent_waits(agent.id,NULL);
  UPDATE chat.group_webhooks SET token=chat_private.new_group_webhook_token(), token_rotated_at=now(),
    disabled_at=coalesce(disabled_at,now()), updated_at=now() WHERE created_by=agent.id AND deleted_at IS NULL;
  receipt := identity.set_agent_session_archival(p_agent_user_id,p_device_id,p_operation_id,p_revision,p_archived_at,p_intervals);
  RETURN receipt;
END;
$body$;
REVOKE ALL ON FUNCTION identity.archive_agent_detached(text,text,uuid,bigint,timestamptz,jsonb) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION identity.archive_agent_detached(text,text,uuid,bigint,timestamptz,jsonb) TO authenticated;
