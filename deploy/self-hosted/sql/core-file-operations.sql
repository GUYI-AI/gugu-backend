-- Run only when assembling the community-only schema. Hosted installs retain the existing extensions.
CREATE OR REPLACE FUNCTION chat.file_resolve_as(p_ref jsonb, p_as text) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
    -- A message that stands but its reader may not read is `denied`, not `gone` (20261218100000_file_resolve_denied).
    SELECT CASE WHEN answer.r->>'status' = 'gone' AND p_ref ? 'message_id'
            AND EXISTS (SELECT 1 FROM chat.messages m WHERE m.id = p_ref->>'message_id' AND m.retracted_at IS NULL AND m.deleted_at IS NULL
                AND chat.is_chat_member(m.chat_id, chat.workspace_actor_for(p_as)))
            AND NOT chat.can_read_message(p_ref->>'message_id', chat.workspace_actor_for(p_as))
        THEN jsonb_build_object('status', 'denied') ELSE answer.r END
    FROM (SELECT chat.file_resolve_preview_base(p_ref, p_as) AS r) answer
$$;
GRANT EXECUTE ON FUNCTION chat.file_resolve_as(jsonb, text) TO authenticated;

-- Core uploads retain their original bytes. The hosted file service handles document import.
CREATE OR REPLACE FUNCTION chat.workspace_ingest_upload(p_key text) RETURNS void
LANGUAGE sql SECURITY DEFINER SET search_path = '' AS $$
    SELECT NULL::void
$$;
REVOKE ALL ON FUNCTION chat.workspace_ingest_upload(text) FROM PUBLIC, anon, authenticated, service_role;

NOTIFY pgrst, 'reload schema';
