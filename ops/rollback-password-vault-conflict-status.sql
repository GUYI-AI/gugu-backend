BEGIN;
SET LOCAL lock_timeout = '5s';
SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('gugu:foundation-install:v1', 0));
DO $order$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM gugu_install.releases WHERE version = '20261224230100_password_vault_conflict_status')
       OR EXISTS (SELECT 1 FROM gugu_install.releases WHERE version <> 'foundation-v1' AND version > '20261224230100_password_vault_conflict_status') THEN
        RAISE EXCEPTION '20261224230100_password_vault_conflict_status rollback requires its release and no later release';
    END IF;
END $order$;

CREATE OR REPLACE FUNCTION identity.password_vault_append(p_owner text, p_entry jsonb)
 RETURNS void
 LANGUAGE plpgsql
 SET search_path TO 'pg_catalog'
AS $function$
BEGIN
    IF jsonb_typeof(p_entry) IS DISTINCT FROM 'object' OR jsonb_typeof(p_entry->'seq') IS DISTINCT FROM 'number'
        OR jsonb_typeof(p_entry->'body') IS DISTINCT FROM 'string' OR jsonb_typeof(p_entry->'signature') IS DISTINCT FROM 'string' THEN
        RAISE EXCEPTION 'PASSWORD_VAULT_INPUT: membership entry' USING ERRCODE = '22023';
    END IF;
    IF (p_entry->>'seq')::bigint IS DISTINCT FROM COALESCE((SELECT max(seq) FROM identity.password_vault_log WHERE owner_user_id = p_owner), 0) + 1 THEN
        RAISE EXCEPTION 'PASSWORD_VAULT_STALE: membership changed' USING ERRCODE = '40001';
    END IF;
    INSERT INTO identity.password_vault_log(owner_user_id, seq, body, signature, attestation)
    VALUES (p_owner, (p_entry->>'seq')::bigint, p_entry->>'body', p_entry->>'signature', p_entry->>'attestation');
END;
$function$;

CREATE OR REPLACE FUNCTION identity.password_vault_approve(p_approver_device_id text, p_device_id text, p_public_key text, p_scope text, p_epoch integer, p_shares jsonb, p_entry jsonb)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog'
AS $function$
DECLARE owner_id text := identity.password_vault_owner(p_approver_device_id);
BEGIN
    PERFORM identity.password_vault_member(owner_id, p_approver_device_id, true);
    PERFORM identity.password_vault_write(owner_id);
    PERFORM identity.password_vault_append(owner_id, p_entry);
    IF p_scope IS NULL OR p_scope NOT IN ('full','granted') THEN RAISE EXCEPTION 'PASSWORD_VAULT_INPUT: scope' USING ERRCODE = '22023'; END IF;
    IF p_epoch IS DISTINCT FROM (SELECT key_epoch FROM identity.password_vault_heads WHERE owner_user_id = owner_id) THEN
        RAISE EXCEPTION 'PASSWORD_VAULT_STALE: key epoch changed' USING ERRCODE = '40001';
    END IF;
    UPDATE identity.password_vault_devices SET status = 'approved', scope = p_scope, approved_at = clock_timestamp()
     WHERE owner_user_id = owner_id AND device_id = p_device_id AND status = 'pending' AND public_key = p_public_key
       AND approver_device_id = p_approver_device_id AND device_nonce IS NOT NULL;
    IF NOT FOUND THEN RAISE EXCEPTION 'PASSWORD_VAULT_STATE: request is not ready for approval' USING ERRCODE = '55000'; END IF;
    IF EXISTS (SELECT 1 FROM jsonb_array_elements(COALESCE(p_shares, '[]'::jsonb)) s WHERE s->>'deviceId' IS DISTINCT FROM p_device_id) THEN
        RAISE EXCEPTION 'PASSWORD_VAULT_INPUT: approval shares belong to the approved device' USING ERRCODE = '22023';
    END IF;
    PERFORM identity.password_vault_put_shares(owner_id, p_epoch, p_shares);
    IF p_scope = 'full' AND NOT EXISTS (SELECT 1 FROM identity.password_vault_shares WHERE owner_user_id = owner_id
        AND device_id = p_device_id AND key_epoch = p_epoch AND item_id IS NULL) THEN
        RAISE EXCEPTION 'PASSWORD_VAULT_INPUT: a full device receives the vault key' USING ERRCODE = '22023';
    END IF;
END;
$function$;

CREATE OR REPLACE FUNCTION identity.password_vault_delete(p_device_id text, p_item_id uuid, p_expected_version bigint)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog'
AS $function$
DECLARE owner_id text := identity.password_vault_owner(p_device_id); next_revision bigint;
BEGIN
    PERFORM identity.password_vault_member(owner_id, p_device_id, true);
    next_revision := identity.password_vault_write(owner_id);
    UPDATE identity.password_vault_items SET version = version + 1, wrapped_key = NULL, ciphertext = NULL, deleted_at = clock_timestamp(),
        revision = next_revision, updated_by_device_id = p_device_id, updated_at = clock_timestamp()
     WHERE owner_user_id = owner_id AND item_id = p_item_id AND version = p_expected_version AND deleted_at IS NULL;
    IF NOT FOUND THEN RAISE EXCEPTION 'PASSWORD_VAULT_STALE: item changed' USING ERRCODE = '40001'; END IF;
    DELETE FROM identity.password_vault_shares WHERE owner_user_id = owner_id AND item_id = p_item_id;
    RETURN jsonb_build_object('revision', next_revision::text);
END;
$function$;

CREATE OR REPLACE FUNCTION identity.password_vault_recover(p_device_id text, p_proof text, p_public_key text, p_epoch integer, p_sealed_key text, p_entry jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog'
AS $function$
DECLARE owner_id text := identity.password_vault_owner(p_device_id); head identity.password_vault_heads; next_revision bigint;
BEGIN
    next_revision := identity.password_vault_write(owner_id);
    head := identity.password_vault_recovery_proven(owner_id, p_proof);
    IF p_epoch IS DISTINCT FROM head.key_epoch THEN RAISE EXCEPTION 'PASSWORD_VAULT_STALE: key epoch changed' USING ERRCODE = '40001'; END IF;
    PERFORM identity.password_vault_append(owner_id, p_entry);
    DELETE FROM identity.password_vault_devices WHERE owner_user_id = owner_id AND device_id = p_device_id;
    INSERT INTO identity.password_vault_devices(owner_user_id, device_id, public_key, status, scope, approved_at)
    VALUES (owner_id, p_device_id, p_public_key, 'approved', 'full', clock_timestamp());
    PERFORM identity.password_vault_put_shares(owner_id, p_epoch, jsonb_build_array(jsonb_build_object('deviceId', p_device_id, 'sealed', p_sealed_key)));
    UPDATE identity.password_vault_heads SET recovery_public_key = NULL, recovery_verifier = NULL, recovery_sealed = NULL
     WHERE owner_user_id = owner_id;
    RETURN jsonb_build_object('epoch', p_epoch, 'revision', next_revision::text);
END;
$function$;

CREATE OR REPLACE FUNCTION identity.password_vault_rotate(p_device_id text, p_epoch integer, p_remove_device_ids text[], p_items jsonb, p_shares jsonb, p_recovery jsonb, p_entry jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog'
AS $function$
DECLARE owner_id text := identity.password_vault_owner(p_device_id); next_revision bigint; next_epoch integer; live integer; item jsonb;
BEGIN
    PERFORM identity.password_vault_member(owner_id, p_device_id, true);
    IF p_device_id = ANY(COALESCE(p_remove_device_ids, '{}')) THEN RAISE EXCEPTION 'PASSWORD_VAULT_INPUT: cannot remove itself' USING ERRCODE = '22023'; END IF;
    next_revision := identity.password_vault_write(owner_id);
    PERFORM identity.password_vault_append(owner_id, p_entry);
    IF p_epoch IS DISTINCT FROM (SELECT key_epoch FROM identity.password_vault_heads WHERE owner_user_id = owner_id) THEN
        RAISE EXCEPTION 'PASSWORD_VAULT_STALE: key epoch changed' USING ERRCODE = '40001';
    END IF;
    SELECT count(*) INTO live FROM identity.password_vault_items WHERE owner_user_id = owner_id AND deleted_at IS NULL;
    IF jsonb_typeof(COALESCE(p_items, '[]'::jsonb)) <> 'array' OR live <> jsonb_array_length(COALESCE(p_items, '[]'::jsonb))
        OR live <> (SELECT count(DISTINCT x->>'itemId') FROM jsonb_array_elements(COALESCE(p_items, '[]'::jsonb)) x) THEN
        RAISE EXCEPTION 'PASSWORD_VAULT_STALE: items changed' USING ERRCODE = '40001';
    END IF;
    next_epoch := p_epoch + 1;
    DELETE FROM identity.password_vault_devices WHERE owner_user_id = owner_id AND device_id = ANY(COALESCE(p_remove_device_ids, '{}'));
    DELETE FROM identity.password_vault_shares WHERE owner_user_id = owner_id;
    FOR item IN SELECT * FROM jsonb_array_elements(COALESCE(p_items, '[]'::jsonb)) LOOP
        UPDATE identity.password_vault_items SET version = version + 1, key_epoch = next_epoch, wrapped_key = item->>'wrappedKey',
            ciphertext = item->>'ciphertext', revision = next_revision, updated_by_device_id = p_device_id, updated_at = clock_timestamp()
         WHERE owner_user_id = owner_id AND item_id = (item->>'itemId')::uuid AND deleted_at IS NULL AND version = (item->>'expectedVersion')::bigint;
        IF NOT FOUND THEN RAISE EXCEPTION 'PASSWORD_VAULT_STALE: item changed' USING ERRCODE = '40001'; END IF;
    END LOOP;
    UPDATE identity.password_vault_heads SET key_epoch = next_epoch, rotation_required = false,
        recovery_public_key = CASE WHEN p_recovery IS NULL THEN NULL ELSE COALESCE(p_recovery->>'publicKey', recovery_public_key) END,
        recovery_verifier = CASE WHEN p_recovery IS NULL THEN NULL ELSE COALESCE(p_recovery->>'verifier', recovery_verifier) END,
        recovery_sealed = p_recovery->>'sealed'
     WHERE owner_user_id = owner_id;
    PERFORM identity.password_vault_put_shares(owner_id, next_epoch, p_shares);
    -- Every full device that stays (the rotating one included) receives the new vault key.
    IF EXISTS (SELECT 1 FROM identity.password_vault_devices v WHERE v.owner_user_id = owner_id AND v.status = 'approved' AND v.scope = 'full'
        AND NOT EXISTS (SELECT 1 FROM identity.password_vault_shares s WHERE s.owner_user_id = owner_id AND s.device_id = v.device_id
            AND s.key_epoch = next_epoch AND s.item_id IS NULL)) THEN
        RAISE EXCEPTION 'PASSWORD_VAULT_INPUT: every remaining full device receives the new key' USING ERRCODE = '22023';
    END IF;
    RETURN jsonb_build_object('epoch', next_epoch, 'revision', next_revision::text);
END;
$function$;

CREATE OR REPLACE FUNCTION identity.password_vault_save(p_device_id text, p_item_id uuid, p_expected_version bigint, p_epoch integer, p_wrapped_key text, p_ciphertext text, p_shares jsonb DEFAULT '[]'::jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog'
AS $function$
DECLARE owner_id text := identity.password_vault_owner(p_device_id); next_revision bigint; current identity.password_vault_items;
    next_version bigint; my_scope text;
BEGIN
    PERFORM identity.password_vault_member(owner_id, p_device_id, false);
    next_revision := identity.password_vault_write(owner_id);
    IF p_epoch IS DISTINCT FROM (SELECT key_epoch FROM identity.password_vault_heads WHERE owner_user_id = owner_id) THEN
        RAISE EXCEPTION 'PASSWORD_VAULT_STALE: key epoch changed' USING ERRCODE = '40001';
    END IF;
    IF p_item_id IS NULL OR p_expected_version IS NULL OR p_wrapped_key IS NULL OR p_ciphertext IS NULL THEN
        RAISE EXCEPTION 'PASSWORD_VAULT_INPUT: item' USING ERRCODE = '22023';
    END IF;
    SELECT * INTO current FROM identity.password_vault_items WHERE owner_user_id = owner_id AND item_id = p_item_id FOR UPDATE;
    IF COALESCE(current.version, 0) <> p_expected_version THEN
        RAISE EXCEPTION 'PASSWORD_VAULT_STALE: item changed' USING ERRCODE = '40001';
    END IF;
    SELECT scope INTO my_scope FROM identity.password_vault_devices WHERE owner_user_id = owner_id AND device_id = p_device_id;
    IF my_scope = 'granted' AND (current.wrapped_key IS NULL OR current.wrapped_key <> p_wrapped_key OR NOT EXISTS (
        SELECT 1 FROM identity.password_vault_shares WHERE owner_user_id = owner_id AND device_id = p_device_id
           AND item_id = p_item_id AND key_epoch = p_epoch)) THEN
        RAISE EXCEPTION 'PASSWORD_VAULT_DEVICE: this device may only edit items it holds' USING ERRCODE = '42501';
    END IF;
    IF current.item_id IS NULL AND (SELECT count(*) FROM identity.password_vault_items WHERE owner_user_id = owner_id) >= 10000 THEN
        RAISE EXCEPTION 'PASSWORD_VAULT_LIMIT: too many items' USING ERRCODE = '54000';
    END IF;
    next_version := p_expected_version + 1;
    INSERT INTO identity.password_vault_items(owner_user_id, item_id, version, key_epoch, wrapped_key, ciphertext, revision, updated_by_device_id)
    VALUES (owner_id, p_item_id, next_version, p_epoch, p_wrapped_key, p_ciphertext, next_revision, p_device_id)
    ON CONFLICT (owner_user_id, item_id) DO UPDATE SET version = EXCLUDED.version, key_epoch = EXCLUDED.key_epoch,
        wrapped_key = EXCLUDED.wrapped_key, ciphertext = EXCLUDED.ciphertext, deleted_at = NULL, revision = EXCLUDED.revision,
        updated_by_device_id = EXCLUDED.updated_by_device_id, updated_at = clock_timestamp();
    IF my_scope = 'full' THEN
        DELETE FROM identity.password_vault_shares WHERE owner_user_id = owner_id AND item_id = p_item_id;
        PERFORM identity.password_vault_put_shares(owner_id, p_epoch, (SELECT COALESCE(jsonb_agg(s || jsonb_build_object('itemId', p_item_id)), '[]'::jsonb)
            FROM jsonb_array_elements(COALESCE(p_shares, '[]'::jsonb)) s));
    END IF;
    RETURN jsonb_build_object('version', next_version::text, 'revision', next_revision::text);
END;
$function$;

CREATE OR REPLACE FUNCTION identity.password_vault_set_recovery(p_device_id text, p_epoch integer, p_public_key text, p_verifier text, p_sealed text, p_entry jsonb)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog'
AS $function$
DECLARE owner_id text := identity.password_vault_owner(p_device_id);
BEGIN
    PERFORM identity.password_vault_member(owner_id, p_device_id, true);
    PERFORM identity.password_vault_write(owner_id);
    PERFORM identity.password_vault_append(owner_id, p_entry);
    UPDATE identity.password_vault_heads SET recovery_public_key = p_public_key, recovery_verifier = p_verifier, recovery_sealed = p_sealed
     WHERE owner_user_id = owner_id AND key_epoch = p_epoch AND recovery_public_key IS NULL;
    IF NOT FOUND THEN RAISE EXCEPTION 'PASSWORD_VAULT_STALE: epoch changed or a recovery code exists' USING ERRCODE = '40001'; END IF;
END;
$function$;

GRANT EXECUTE ON FUNCTION identity.password_vault_approve(p_approver_device_id text, p_device_id text, p_public_key text, p_scope text, p_epoch integer, p_shares jsonb, p_entry jsonb) TO authenticated;
GRANT EXECUTE ON FUNCTION identity.password_vault_delete(p_device_id text, p_item_id uuid, p_expected_version bigint) TO authenticated;
GRANT EXECUTE ON FUNCTION identity.password_vault_recover(p_device_id text, p_proof text, p_public_key text, p_epoch integer, p_sealed_key text, p_entry jsonb) TO authenticated;
GRANT EXECUTE ON FUNCTION identity.password_vault_rotate(p_device_id text, p_epoch integer, p_remove_device_ids text[], p_items jsonb, p_shares jsonb, p_recovery jsonb, p_entry jsonb) TO authenticated;
GRANT EXECUTE ON FUNCTION identity.password_vault_save(p_device_id text, p_item_id uuid, p_expected_version bigint, p_epoch integer, p_wrapped_key text, p_ciphertext text, p_shares jsonb) TO authenticated;
GRANT EXECUTE ON FUNCTION identity.password_vault_set_recovery(p_device_id text, p_epoch integer, p_public_key text, p_verifier text, p_sealed text, p_entry jsonb) TO authenticated;

DELETE FROM gugu_install.releases WHERE version = '20261224230100_password_vault_conflict_status';
COMMIT;
