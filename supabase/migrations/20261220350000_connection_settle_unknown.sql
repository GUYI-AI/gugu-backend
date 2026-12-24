-- A device settles its own operation recorded as CONNECTION_OUTCOME_UNKNOWN.
--
-- An effect cut off between admission and its outcome used to be acknowledged as
-- terminal CONNECTION_OUTCOME_UNKNOWN, after which every new-task admission of
-- the owner refused until an operator ran connection_resolve_unknown_outcome.
-- Clients now settle such an effect from what the device shows (the account is
-- gone after a remove; the account is there, and default when asked, after a
-- save), never by running it again. This is that settlement for operations a
-- client already reported as unknown: the device's current runtime records
-- 'applied' (no error code) or 'failed' (a code) for its own operation's unknown
-- admission. 'not-started' is never offered here: it would admit the original
-- effect again, and a client without observation would then replay it.
--
-- It is recorded beside the operator's decisions in
-- connection_unknown_outcome_resolutions (operator 'device:<id>'); the
-- admission receipt stays immutable and no item is written, as for ack.
-- Rollback: ops/rollback-connection-settle-unknown.sql.
CREATE FUNCTION identity.connection_settle_unknown(p_runtime_instance_id text,p_operation_id uuid,p_admission_id uuid,
    p_error_code text DEFAULT NULL) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE owner_id text := identity.connection_owner(); device text; change identity.connection_operations%ROWTYPE;
    admission identity.connection_admissions%ROWTYPE; resolution identity.connection_unknown_outcome_resolutions%ROWTYPE;
    outcome text := CASE WHEN p_error_code IS NULL THEN 'applied' ELSE 'failed' END; head_revision bigint;
BEGIN
    IF p_operation_id IS NULL OR p_admission_id IS NULL OR p_error_code IS NOT NULL
        AND (p_error_code !~ '^[A-Z][A-Z0-9_]{0,63}$' OR p_error_code = 'CONNECTION_OUTCOME_UNKNOWN') THEN
        RAISE EXCEPTION 'Connection settlement is invalid' USING ERRCODE = '22023';
    END IF;
    PERFORM identity.connection_owner_lock(owner_id);
    device := identity.connection_runtime(owner_id,p_runtime_instance_id);
    SELECT * INTO change FROM identity.connection_operations WHERE owner_user_id = owner_id AND operation_id = p_operation_id FOR UPDATE;
    SELECT * INTO admission FROM identity.connection_admissions
      WHERE owner_user_id = owner_id AND operation_id = p_operation_id AND admission_id = p_admission_id;
    IF change.operation_id IS NULL OR admission.admission_id IS NULL OR admission.executor_kind <> 'runtime'
        OR admission.device_id IS DISTINCT FROM device OR change.device_id IS DISTINCT FROM device
        OR change.scope_key IS DISTINCT FROM 'device:' || device OR change.source = 'legacy' THEN
        RAISE EXCEPTION 'Connection settlement is unavailable' USING ERRCODE = '42501';
    END IF;
    SELECT * INTO resolution FROM identity.connection_unknown_outcome_resolutions
      WHERE operation_id = p_operation_id AND admission_id = p_admission_id;
    IF FOUND THEN
        -- The same settlement again answers with the recorded one; any other decision is refused.
        IF resolution.outcome <> outcome OR resolution.error_code IS DISTINCT FROM p_error_code THEN
            RAISE EXCEPTION 'Connection settlement differs from its record' USING ERRCODE = 'PT409';
        END IF;
    ELSE
        IF change.last_admission_id IS DISTINCT FROM p_admission_id OR change.status <> 'failed'
            OR change.error_code IS DISTINCT FROM 'CONNECTION_OUTCOME_UNKNOWN' OR change.terminal_at IS NULL
            OR admission.status <> 'failed' OR NOT admission.terminal
            OR admission.error_code IS DISTINCT FROM 'CONNECTION_OUTCOME_UNKNOWN' THEN
            RAISE EXCEPTION 'Connection operation outcome is not unknown' USING ERRCODE = 'PT409';
        END IF;
        INSERT INTO identity.connection_unknown_outcome_resolutions(operation_id,admission_id,owner_user_id,request_hash,
            outcome,error_code,evidence_hash,operator_id)
          VALUES(p_operation_id,p_admission_id,owner_id,change.request_hash,outcome,p_error_code,
            encode(sha256(convert_to(jsonb_build_object('device',device,'runtime',p_runtime_instance_id,
              'outcome',outcome,'errorCode',p_error_code)::text,'UTF8')),'hex'),'device:' || device)
          RETURNING * INTO resolution;
        UPDATE identity.connection_operations SET
            status = outcome,
            error_code = p_error_code,
            terminal_at = CASE WHEN outcome = 'failed' THEN change.terminal_at END,
            applied_at = CASE WHEN outcome = 'applied' THEN clock_timestamp() END,
            applied_device_id = CASE WHEN outcome = 'applied' THEN device ELSE applied_device_id END
          WHERE operation_id = p_operation_id;
        -- Other devices' admission barriers were held by this operation.
        SELECT revision INTO head_revision FROM identity.connection_heads WHERE owner_user_id = owner_id;
        PERFORM chat.send_user_event(jsonb_build_object('revision',head_revision::text,'scopeKey',change.scope_key,
            'resourceKey',change.resource_key),'connection_changed','gugu:user:' || owner_id || ':events',true);
    END IF;
    RETURN jsonb_build_object('operationId',p_operation_id,'admissionId',p_admission_id,'revision',change.revision::text,
        'status',outcome,'errorCode',p_error_code);
END;
$$;
REVOKE ALL ON FUNCTION identity.connection_settle_unknown(text,uuid,uuid,text) FROM PUBLIC,anon,service_role;
GRANT EXECUTE ON FUNCTION identity.connection_settle_unknown(text,uuid,uuid,text) TO authenticated;
