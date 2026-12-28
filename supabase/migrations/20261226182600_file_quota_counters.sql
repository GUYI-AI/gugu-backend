-- File transfers stop queueing behind one installation-wide lock, and admission stops summing the storage ledger.
--
-- Before: 37 functions took the advisory lock 'gugu:file-transfer:quota' until commit, so every upload and every file
-- send in the installation ran one at a time, and chat.file_transfer_usage summed chat.file_transfer_storage inside it.
--
-- Usage. chat.file_storage_charges records what each stored object counts against: the installation ('global', '*'),
-- the accounts that own or reference it (once each) and the rooms that reference it. chat.file_storage_usage is an
-- append-only ledger of the changes. Statement triggers on the storage and reference tables keep both, so a writer
-- never locks a counter. Usage is the scope's ledger sum plus the uploads still holding room.
--
-- Locks, always in this order (request locks a function takes itself, such as a message id or a send replay, keep
-- their place):
--   1. content locks 'gugu:file-content:<account>': the caller, the accounts whose bytes the transaction is about to
--      touch and the accounts it will add them to, all at once, sorted (chat.file_content_lock), where the old lock
--      stood. Every receipt, upload, reservation, blob, queue and storage row belongs to one account's content, so two
--      transactions that could meet on such a row still run one after the other, as under the old lock; transactions of
--      different accounts meet only on a room's rows and on a room's or the installation's admission;
--   2. chat lines, all of them at once, then rows;
--   3. admission locks 'gugu:file-quota:<scope>:<id>', account before group before global (chat.file_quota_lock),
--      held only where room is admitted. The account one never waits: whoever adds to an account holds its content
--      lock. A transaction that admits to several rooms holds all their lines.
-- Maintenance (collector, expiry, cleanup claim) only tries a content lock and skips what is busy.
--
-- Functions are patched from their live definitions, each replacement matching exactly once, and keep their grants.
-- The definitions they had are kept for ops/rollback-file-quota-counters.sql.
SET LOCAL lock_timeout = '5s';

-- Callers of the old lock that are already running finish first; nothing writes storage until this commits.
SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('gugu:file-transfer:quota', 0));
LOCK TABLE chat.file_transfer_storage, chat.file_transfer_storage_refs IN SHARE ROW EXCLUSIVE MODE;

CREATE TABLE chat.file_storage_charges (
    storage_id uuid NOT NULL,
    scope text NOT NULL,
    scope_id text NOT NULL,
    bytes bigint NOT NULL,
    PRIMARY KEY (storage_id, scope, scope_id)
);
CREATE TABLE chat.file_storage_usage (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    scope text NOT NULL,
    scope_id text NOT NULL,
    bytes bigint NOT NULL
);
CREATE INDEX file_storage_usage_scope_idx ON chat.file_storage_usage (scope, scope_id);
ALTER TABLE chat.file_storage_charges ENABLE ROW LEVEL SECURITY;
ALTER TABLE chat.file_storage_usage ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE chat.file_storage_charges, chat.file_storage_usage FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON TABLE chat.file_storage_charges, chat.file_storage_usage TO service_role;

-- What the given objects should be charged to, from the rows as they are.
CREATE FUNCTION chat.file_storage_wanted(p_storage uuid[])
RETURNS TABLE (storage_id uuid, scope text, scope_id text, bytes bigint)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
    SELECT o.id, s.scope, s.scope_id, o.size_bytes
      FROM chat.file_transfer_storage o
     CROSS JOIN LATERAL (
        SELECT 'global', '*'
        UNION SELECT 'account', o.owner_account WHERE o.owner_account IS NOT NULL
        UNION SELECT 'account', r.account_id FROM chat.file_transfer_storage_refs r WHERE r.storage_id = o.id
        UNION SELECT 'group', r.chat_id FROM chat.file_transfer_storage_refs r WHERE r.storage_id = o.id
     ) s(scope, scope_id)
     WHERE o.id = ANY (p_storage) AND o.state <> 'gone' AND o.size_bytes IS NOT NULL
$$;

-- @@@charge-lock - the objects' rows, in order: writers that hold no content lock (cascades, account erasure) cannot
-- recompute one object at the same time and leave a charge behind. Row locks, not advisory ones: one statement may
-- touch every object of an account, and advisory locks would fill the shared lock table.
CREATE FUNCTION chat.file_storage_charge(p_storage uuid[]) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
BEGIN
    PERFORM 1 FROM chat.file_transfer_storage o WHERE o.id = ANY (p_storage) ORDER BY o.id FOR NO KEY UPDATE;
    WITH delta AS (
        SELECT storage_id, scope, scope_id, w.bytes, COALESCE(w.bytes, 0) - COALESCE(c.bytes, 0) AS change
          FROM chat.file_storage_wanted(p_storage) w
          FULL JOIN (SELECT * FROM chat.file_storage_charges x WHERE x.storage_id = ANY (p_storage)) c
         USING (storage_id, scope, scope_id)
         WHERE w.bytes IS DISTINCT FROM c.bytes
    ), dropped AS (
        DELETE FROM chat.file_storage_charges c USING delta d
         WHERE d.bytes IS NULL AND c.storage_id = d.storage_id AND c.scope = d.scope AND c.scope_id = d.scope_id
    ), kept AS (
        INSERT INTO chat.file_storage_charges (storage_id, scope, scope_id, bytes)
        SELECT d.storage_id, d.scope, d.scope_id, d.bytes FROM delta d WHERE d.bytes IS NOT NULL
        ON CONFLICT (storage_id, scope, scope_id) DO UPDATE SET bytes = EXCLUDED.bytes
    )
    INSERT INTO chat.file_storage_usage (scope, scope_id, bytes)
    SELECT d.scope, d.scope_id, sum(d.change) FROM delta d GROUP BY d.scope, d.scope_id HAVING sum(d.change) <> 0;
END $$;

CREATE FUNCTION chat.file_storage_charged() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE ids uuid[];
BEGIN
    IF TG_OP = 'INSERT' THEN
        ids := ARRAY(SELECT n.id FROM new_rows n);
    ELSIF TG_OP = 'DELETE' THEN
        ids := ARRAY(SELECT o.id FROM old_rows o);
    ELSE
        ids := ARRAY(SELECT n.id FROM new_rows n JOIN old_rows o ON o.id = n.id
            WHERE (n.state = 'gone') <> (o.state = 'gone') OR n.size_bytes IS DISTINCT FROM o.size_bytes
               OR n.owner_account IS DISTINCT FROM o.owner_account);
    END IF;
    IF cardinality(ids) > 0 THEN PERFORM chat.file_storage_charge(ids); END IF;
    RETURN NULL;
END $$;

CREATE FUNCTION chat.file_reference_charged() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE ids uuid[];
BEGIN
    IF TG_OP = 'INSERT' THEN
        ids := ARRAY(SELECT n.storage_id FROM new_rows n);
    ELSIF TG_OP = 'DELETE' THEN
        ids := ARRAY(SELECT o.storage_id FROM old_rows o);
    ELSE
        ids := ARRAY(
            (SELECT n.storage_id FROM (SELECT storage_id, chat_id, account_id FROM new_rows
                EXCEPT SELECT storage_id, chat_id, account_id FROM old_rows) n)
            UNION ALL
            (SELECT o.storage_id FROM (SELECT storage_id, chat_id, account_id FROM old_rows
                EXCEPT SELECT storage_id, chat_id, account_id FROM new_rows) o));
    END IF;
    IF cardinality(ids) > 0 THEN PERFORM chat.file_storage_charge(ids); END IF;
    RETURN NULL;
END $$;

CREATE TRIGGER file_storage_charged_insert AFTER INSERT ON chat.file_transfer_storage
    REFERENCING NEW TABLE AS new_rows FOR EACH STATEMENT EXECUTE FUNCTION chat.file_storage_charged();
CREATE TRIGGER file_storage_charged_update AFTER UPDATE ON chat.file_transfer_storage
    REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows FOR EACH STATEMENT EXECUTE FUNCTION chat.file_storage_charged();
CREATE TRIGGER file_storage_charged_delete AFTER DELETE ON chat.file_transfer_storage
    REFERENCING OLD TABLE AS old_rows FOR EACH STATEMENT EXECUTE FUNCTION chat.file_storage_charged();
CREATE TRIGGER file_reference_charged_insert AFTER INSERT ON chat.file_transfer_storage_refs
    REFERENCING NEW TABLE AS new_rows FOR EACH STATEMENT EXECUTE FUNCTION chat.file_reference_charged();
CREATE TRIGGER file_reference_charged_update AFTER UPDATE ON chat.file_transfer_storage_refs
    REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows FOR EACH STATEMENT EXECUTE FUNCTION chat.file_reference_charged();
CREATE TRIGGER file_reference_charged_delete AFTER DELETE ON chat.file_transfer_storage_refs
    REFERENCING OLD TABLE AS old_rows FOR EACH STATEMENT EXECUTE FUNCTION chat.file_reference_charged();

-- The accounts whose content the named things are: receipts, uploads, blobs, folder files, messages, accounts
-- themselves, everything an account holds a reference to (p_holders), and whoever holds bytes still to arrive
-- (settling admits their references). A file being replaced (p_replaced) also counts its maker: the new bytes are
-- charged to them. A file only read or sent does not, so a call from inside never asks for more than the call outside.
CREATE FUNCTION chat.file_content_owners(p_keys text[], p_blobs uuid[], p_items text[], p_messages text[],
    p_accounts text[], p_holders text[], p_replaced text[]) RETURNS text[]
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
    WITH items AS (
        SELECT w.blob_id, w.created_by, x.replaced
          FROM (SELECT i, false AS replaced FROM pg_catalog.unnest(p_items) i
                UNION ALL SELECT i, true FROM pg_catalog.unnest(p_replaced) i) x
          JOIN chat.workspace_items w ON w.id = CASE
            WHEN x.i ~* '^\s*[0-9a-f]{8}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{12}\s*$' THEN x.i::uuid END
    ), blobs AS (
        SELECT b.blob_id FROM pg_catalog.unnest(p_blobs) b(blob_id)
        UNION SELECT u.blob_id FROM chat.file_blob_uploads u WHERE u.staging_key = ANY (p_keys)
        UNION SELECT i.blob_id FROM items i
        UNION SELECT COALESCE(m.file_blob_id, w.blob_id) FROM chat.messages m
            LEFT JOIN chat.workspace_items w ON w.id = m.file_item_id WHERE m.id = ANY (p_messages)
        UNION SELECT o.blob_id FROM chat.file_transfer_storage_refs r
            JOIN chat.file_transfer_storage o ON o.id = r.storage_id WHERE r.account_id = ANY (p_holders)
    ), actors AS (
        SELECT a.actor FROM pg_catalog.unnest(p_accounts || p_holders) a(actor) WHERE a.actor IS NOT NULL
        UNION SELECT u.uploader FROM chat.file_blob_uploads u WHERE u.staging_key = ANY (p_keys)
        UNION SELECT u.account_id FROM chat.file_transfer_uploads u WHERE u.staging_key = ANY (p_keys)
        UNION SELECT COALESCE(f.created_by, 'legacy:unknown') FROM chat.file_blobs f JOIN blobs b ON b.blob_id = f.id
        UNION SELECT i.created_by FROM items i WHERE i.replaced AND i.created_by IS NOT NULL
        UNION SELECT m.sender_user_id FROM chat.file_blobs f JOIN blobs b ON b.blob_id = f.id
            JOIN chat.messages m ON m.file_blob_id = f.id WHERE f.bucket_id = 'pending'
        UNION SELECT w.created_by FROM chat.file_blobs f JOIN blobs b ON b.blob_id = f.id
            JOIN chat.workspace_items w ON w.blob_id = f.id WHERE f.bucket_id = 'pending'
    )
    SELECT COALESCE(array_agg(DISTINCT COALESCE(chat.file_transfer_account(actor), actor)
        ORDER BY COALESCE(chat.file_transfer_account(actor), actor)), '{}') FROM actors
$$;

-- @@@content-lock - all at once and sorted, the caller's own account always among them: a send takes this again from
-- inside (send_message_idempotent, after the lines), and that call must find everything already held. A file can change
-- hands while this waits (new content put into it), so the set is read again afterwards; if it grew, the locks are
-- given back (subtransaction) and taken again.
CREATE FUNCTION chat.file_content_lock(p_keys text[] DEFAULT '{}', p_blobs uuid[] DEFAULT '{}',
    p_items text[] DEFAULT '{}', p_messages text[] DEFAULT '{}', p_accounts text[] DEFAULT '{}',
    p_holders text[] DEFAULT '{}', p_replaced text[] DEFAULT '{}') RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE wanted text[]; owner_id text;
BEGIN
    p_accounts := p_accounts || ARRAY[auth.uid()::text];
    LOOP
        BEGIN
            wanted := chat.file_content_owners(p_keys, p_blobs, p_items, p_messages, p_accounts, p_holders, p_replaced);
            FOREACH owner_id IN ARRAY wanted LOOP
                PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('gugu:file-content:' || owner_id, 0));
            END LOOP;
            IF chat.file_content_owners(p_keys, p_blobs, p_items, p_messages, p_accounts, p_holders, p_replaced) <@ wanted THEN
                RETURN;
            END IF;
            RAISE EXCEPTION USING ERRCODE = 'GUL01';
        EXCEPTION WHEN SQLSTATE 'GUL01' THEN NULL;
        END;
    END LOOP;
END $$;

-- For maintenance: take one blob's or one upload's content lock if nobody holds it.
CREATE FUNCTION chat.file_content_try(p_blob uuid, p_key text DEFAULT NULL) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE owner_id text; free boolean := true;
BEGIN
    FOREACH owner_id IN ARRAY chat.file_content_owners(ARRAY[p_key], ARRAY[p_blob], '{}', '{}', '{}', '{}', '{}') LOOP
        free := free AND pg_catalog.pg_try_advisory_xact_lock(
            pg_catalog.hashtextextended('gugu:file-content:' || owner_id, 0));
    END LOOP;
    RETURN free;
END $$;

-- Before a delete takes the line: the content locks of every file in the folder (or of the one file), because one
-- transaction queues all their blobs for collection. Nothing to lock where nothing holds stored bytes.
CREATE FUNCTION chat.file_tree_lock(p_item text) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE items uuid[]; blobs uuid[];
BEGIN
    IF p_item !~* '^\s*[0-9a-f]{8}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{12}\s*$' THEN RETURN; END IF;
    WITH RECURSIVE sub AS (
        SELECT w.id, w.blob_id, w.preview_blob_id, 1 AS depth FROM chat.workspace_items w WHERE w.id = btrim(p_item)::uuid
        UNION ALL
        SELECT c.id, c.blob_id, c.preview_blob_id, sub.depth + 1
          FROM chat.workspace_items c JOIN sub ON c.parent_id = sub.id WHERE sub.depth < 64
    )
    SELECT array_agg(id), array_remove(array_agg(blob_id) || array_agg(preview_blob_id), NULL) INTO items, blobs FROM sub;
    IF cardinality(blobs) > 0 THEN
        PERFORM chat.file_content_lock(p_blobs => blobs,
            p_keys => ARRAY(SELECT u.staging_key FROM chat.file_blob_uploads u WHERE u.item_id = ANY (items)));
    END IF;
END $$;

-- Admission to one scope: serialises those who read its usage to admit more, and folds its ledger into one row.
CREATE FUNCTION chat.file_quota_lock(p_scope text, p_id text) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
BEGIN
    PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('gugu:file-quota:' || p_scope || ':' || p_id, 0));
    WITH gone AS (
        DELETE FROM chat.file_storage_usage u WHERE u.scope = p_scope AND u.scope_id = p_id RETURNING u.bytes
    )
    INSERT INTO chat.file_storage_usage (scope, scope_id, bytes)
    SELECT p_scope, p_id, sum(bytes) FROM gone HAVING sum(bytes) <> 0;
END $$;

-- Settling repoints every message and file of a pending upload, in whatever rooms they are, onto its stored bytes:
-- the content lock, then every such room's line.
CREATE FUNCTION chat.file_settle_lock(p_pending_key text, p_upload_key text, p_uploader text, p_sha256 text)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE blobs uuid[];
BEGIN
    PERFORM chat.file_content_lock(p_keys => ARRAY[p_pending_key, p_upload_key], p_accounts => ARRAY[p_uploader]);
    blobs := ARRAY(
        SELECT u.blob_id FROM chat.file_blob_uploads u
         WHERE u.staging_key IN (p_pending_key, p_upload_key) AND u.uploader = p_uploader
        UNION
        SELECT b.id FROM chat.file_blobs b WHERE b.bucket_id = 'oss' AND b.object_name = 'u/' || p_uploader || '/'
            || COALESCE(lower(btrim(p_sha256)), (SELECT f.sha256 FROM chat.file_blob_uploads u
                JOIN chat.file_blobs f ON f.id = u.blob_id
                WHERE u.staging_key = p_upload_key AND u.uploader = p_uploader)));
    PERFORM chat.lock_lines(ARRAY(
        SELECT m.chat_id FROM chat.messages m WHERE m.file_blob_id = ANY (blobs)
        UNION SELECT m.chat_id FROM chat.workspace_items w JOIN chat.messages m ON m.file_item_id = w.id
            WHERE w.blob_id = ANY (blobs)
        UNION SELECT w.chat_id FROM chat.workspace_items w WHERE w.blob_id = ANY (blobs)));
END $$;

-- A send of several files may name several accounts' bytes and several rooms: all of both, before its first file. The
-- forward replay keys keep attachment_forward's own order (key, then content, then line).
CREATE FUNCTION chat.file_send_lock(p_files jsonb) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE message_id text;
BEGIN
    FOR message_id IN SELECT DISTINCT f->>'p_message_id' FROM pg_catalog.jsonb_array_elements(p_files) f
        WHERE f->>'op' = 'forward' AND f->>'p_message_id' IS NOT NULL ORDER BY 1 LOOP
        PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('chat.attachment_forward:' || message_id, 0));
    END LOOP;
    PERFORM chat.file_content_lock(
        p_keys => ARRAY(SELECT f->>'p_staging_key' FROM pg_catalog.jsonb_array_elements(p_files) f),
        p_items => ARRAY(SELECT f->>'p_item_id' FROM pg_catalog.jsonb_array_elements(p_files) f WHERE f->>'op' = 'share'),
        p_replaced => ARRAY(SELECT COALESCE(f->>'p_item_id', f->>'p_item') FROM pg_catalog.jsonb_array_elements(p_files) f
            WHERE f->>'op' IN ('commit', 'publish')),
        p_messages => ARRAY(SELECT f->>'p_source_message_id' FROM pg_catalog.jsonb_array_elements(p_files) f));
    PERFORM chat.lock_lines(ARRAY(SELECT COALESCE(f->>'p_chat_id', f->>'p_chat')
        FROM pg_catalog.jsonb_array_elements(p_files) f));
END $$;

-- The same rooms as before, plus the rooms whose folder holds the bytes: settling imports a document there.
CREATE OR REPLACE FUNCTION chat.lock_blob_lines(p_blob uuid) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO '' AS $$
BEGIN
    PERFORM chat.lock_lines(ARRAY(SELECT ms.chat_id FROM chat.messages ms WHERE ms.file_blob_id=p_blob
        UNION SELECT ms.chat_id FROM chat.workspace_items w JOIN chat.messages ms ON ms.file_item_id=w.id WHERE w.blob_id=p_blob
        UNION SELECT w.chat_id FROM chat.workspace_items w WHERE w.blob_id=p_blob));
END $$;

-- Every account that already holds something, before the ledger replaces the sums.
INSERT INTO chat.file_storage_charges (storage_id, scope, scope_id, bytes)
SELECT w.storage_id, w.scope, w.scope_id, w.bytes
  FROM chat.file_storage_wanted(ARRAY(SELECT o.id FROM chat.file_transfer_storage o)) w;
INSERT INTO chat.file_storage_usage (scope, scope_id, bytes)
SELECT scope, scope_id, sum(bytes) FROM chat.file_storage_charges GROUP BY scope, scope_id;

-- What the old sums answer now, to be compared with the new function below.
CREATE TEMP TABLE file_usage_before ON COMMIT DROP AS
SELECT s.scope, s.scope_id, chat.file_transfer_usage('upload', s.scope, s.scope_id) AS bytes FROM (
    SELECT 'global' AS scope, '*' AS scope_id
    UNION SELECT 'account', o.owner_account FROM chat.file_transfer_storage o WHERE o.owner_account IS NOT NULL
    UNION SELECT 'account', r.account_id FROM chat.file_transfer_storage_refs r
    UNION SELECT 'group', r.chat_id FROM chat.file_transfer_storage_refs r
    UNION SELECT 'account', v.account_id FROM chat.file_transfer_reservations v
        WHERE v.kind = 'upload' AND v.state IN ('reserved', 'issued')
    UNION SELECT 'group', v.chat_id FROM chat.file_transfer_reservations v
        WHERE v.kind = 'upload' AND v.state IN ('reserved', 'issued') AND v.chat_id IS NOT NULL
) s;

CREATE TABLE chat_private.file_quota_predecessor (
    identity text PRIMARY KEY,
    definition text NOT NULL,
    acl aclitem[] NOT NULL
);
REVOKE ALL ON TABLE chat_private.file_quota_predecessor FROM PUBLIC, anon, authenticated, service_role;

CREATE TEMP TABLE file_quota_patch (step serial, fn text NOT NULL, expected text NOT NULL, replacement text NOT NULL)
    ON COMMIT DROP;

-- The old lock statement, replaced where it stood ('' when the function needs no lock of its own).
INSERT INTO file_quota_patch (fn, expected, replacement)
SELECT v.fn, 'PERFORM\s+(pg_catalog\.)?pg_advisory_xact_lock\(\s*(pg_catalog\.)?hashtextextended\(''gugu:file-transfer:quota'',\s*0\)\s*\);', v.replacement
FROM (VALUES
 ('chat.attachment_declare(text,text,bigint,text,integer,integer,text)', 'PERFORM chat.file_content_lock(p_keys => ARRAY[p_staging_key]);'),
 ('chat.attachment_place(text,text,text,text,text,boolean,boolean,uuid,integer,timestamp with time zone)', 'PERFORM chat.file_content_lock(p_keys => ARRAY[p_staging_key], p_replaced => ARRAY[p_item_id::text]);'),
 ('chat.attachment_place_forward(text,text,text,text,boolean,text)', 'PERFORM chat.file_content_lock(p_messages => ARRAY[p_source_message_id]);'),
 ('chat.attachment_place_share(uuid,text,text,text,text,boolean)', 'PERFORM chat.file_content_lock(p_items => ARRAY[p_item_id::text]);'),
 ('chat.file_blob_gc_finish(uuid,uuid)', 'PERFORM chat.file_content_lock(p_blobs => ARRAY[p_blob_id]);'),
 ('chat.file_blob_register(text,text,text,bigint,text,integer,integer)', 'PERFORM chat.file_content_lock(p_keys => ARRAY[p_staging_key], p_accounts => ARRAY[p_uploader]);'),
 ('chat.file_blob_settle(text,text,text,text,bigint,text,integer,integer,jsonb)', 'PERFORM chat.file_settle_lock(p_pending_key, p_upload_key, p_uploader, p_sha256);'),
 ('chat.file_device_upload_settle(uuid,text)', 'PERFORM chat.file_content_lock(p_keys => ARRAY[p_staging_key], p_replaced => ARRAY[p_item::text]);'),
 ('chat.file_managed_upload_closed(text,text)', 'PERFORM chat.file_content_lock(p_keys => ARRAY[p_key]);'),
 ('chat.file_managed_upload_direct_as(uuid,text,text,bigint,text,text)', 'PERFORM chat.file_content_lock(p_accounts => ARRAY[u]);'),
 ('chat.file_managed_upload_registered(text,text,jsonb)', 'PERFORM chat.file_content_lock(p_keys => ARRAY[p_key], p_accounts => ARRAY[p_user]);'),
 ('chat.file_preview_offer(text,text,text)', 'PERFORM chat.file_content_lock(p_keys => ARRAY[p_key], p_accounts => ARRAY[p_uploader]);'),
 ('chat.file_replace_as(text,text,text,integer,timestamp with time zone)', 'PERFORM chat.file_content_lock(p_keys => ARRAY[p_staging_key], p_replaced => ARRAY[p_item_id]);'),
 ('chat.file_transfer_inventory(jsonb)', 'PERFORM chat.file_content_lock(p_blobs => ARRAY(SELECT x.id FROM chat.file_blobs x JOIN jsonb_array_elements(p_objects) i ON x.bucket_id=i->>''bucket_id'' AND x.object_name=i->>''object_name''));'),
 ('chat.file_transfer_reference_guard()', ''),
 ('chat.file_transfer_reserve(uuid,text,text,text,bigint,text)', 'PERFORM chat.file_content_lock(p_accounts => ARRAY[p_account]);'),
 ('chat.file_transfer_track(uuid,text,text)', 'PERFORM chat.file_content_lock(p_blobs => ARRAY[p_blob], p_accounts => ARRAY[p_actor]);'),
 ('chat.file_upload_cleanup_done(text,text)', 'PERFORM chat.file_content_lock(p_keys => ARRAY[p_key]);'),
 ('chat.file_upload_take(text)', 'PERFORM chat.file_content_lock(p_keys => ARRAY[p_staging_key]);'),
 ('chat.files_replace_stage(uuid,text,text,text,integer,jsonb,boolean,timestamp with time zone)', 'PERFORM chat.file_content_lock(p_keys => ARRAY[p_key], p_replaced => ARRAY[p_item::text]);'),
 ('chat.folder_file_put(text,text,text,text,uuid,text,text,text[],boolean,jsonb)', 'PERFORM chat.file_content_lock(p_blobs => ARRAY[p_blob_id]);'),
 ('chat.messages_file_ref()', 'PERFORM chat.file_content_lock(p_blobs => ARRAY[NEW.file_blob_id], p_items => ARRAY[NEW.file_item_id::text]);'),
 ('chat.send_friend_file_as_owner(text,text,text,text,text,text)', 'PERFORM chat.file_content_lock(p_keys => ARRAY[p_staging_key]);'),
 ('chat.send_message_idempotent(text,text,text,text[],text,text,text,text,boolean,boolean,text,uuid,integer,text,uuid,boolean)', 'PERFORM chat.file_content_lock(p_blobs => ARRAY[p_file_blob_id], p_items => ARRAY[p_file_item_id::text], p_accounts => ARRAY[p_sender_user_id]);'),
 ('chat.sticker_reshare_as(text,text,text,text,text[],text)', 'PERFORM chat.file_content_lock(p_messages => ARRAY[p_source_message_id]);'),
 ('chat.upload_place(text,text,text,text,text,text[],boolean,boolean)', 'PERFORM chat.file_content_lock(p_keys => ARRAY[p_staging_key]);'),
 ('chat.workspace_copy_as(text,text,text,text)', 'PERFORM chat.file_content_lock(p_items => ARRAY[p_item_id]);'),
 ('chat.workspace_import_document(uuid,uuid,jsonb)', 'PERFORM chat.file_content_lock(p_blobs => ARRAY[p_blob], p_replaced => ARRAY[p_item::text]);'),
 ('chat.workspace_item_for(text,text,boolean)', ''),
 -- It locked the row and only then, in a trigger, the line.
 ('chat.workspace_set_metadata(uuid,text,jsonb)', 'PERFORM chat.lock_item_line(p_item_id);'),
 ('file_private.link_project_message(uuid,text)', ''),
 ('file_private.publish_revision(uuid,text,text,text,text,text,bigint,text,text,integer,uuid,integer,integer,timestamp with time zone,boolean,text,text)', 'PERFORM chat.file_content_lock(p_replaced => ARRAY[p_item::text]);'),
 ('file_private.storage_mark_audit_base(jsonb,text,text)', 'PERFORM chat.file_content_lock(p_holders => ARRAY[auth.uid()::text]);'),
 ('identity.assistant_panel_commit(text,uuid,text,text,bigint,text,jsonb,uuid,text,text,text)', '')
) v(fn, replacement);

-- Admission, the maintenance passes and the writers that reach several accounts or several blobs.
INSERT INTO file_quota_patch (fn, expected, replacement) VALUES
 ('chat.file_transfer_reference_guard()', 'IF NOT covered THEN',
  'IF NOT covered THEN PERFORM chat.file_quota_lock(''account'',NEW.account_id); PERFORM chat.file_quota_lock(''group'',NEW.chat_id);'),
 ('chat.file_transfer_reserve(uuid,text,text,text,bigint,text)', 'FOREACH scope_name IN ARRAY',
  'IF p_kind=''upload'' THEN PERFORM chat.file_quota_lock(''account'',p_account); IF group_id IS NOT NULL THEN PERFORM chat.file_quota_lock(''group'',group_id); END IF; PERFORM chat.file_quota_lock(''global'',''*''); END IF;
    FOREACH scope_name IN ARRAY'),
 ('chat.file_blob_gc_claim(integer,integer)',
  'IF NOT pg_try_advisory_xact_lock\(hashtextextended\(''gugu:file-transfer:quota'',\s*0\)\) THEN RETURN; END IF;', ''),
 ('chat.file_blob_gc_claim(integer,integer)',
  'v_held := chat\.file_blob_held_until\(r\.blob_id\);',
  'IF NOT chat.file_content_try(r.blob_id) THEN CONTINUE; END IF;
        v_held := chat.file_blob_held_until(r.blob_id);'),
 ('chat.file_transfer_expire(integer)',
  'IF NOT pg_try_advisory_xact_lock\(hashtextextended\(''gugu:file-transfer:quota'',\s*0\)\) THEN RETURN 0; END IF;', ''),
 ('chat.file_transfer_expire(integer)',
  'UPDATE chat\.file_transfer_storage_refs SET expired_at=now\(\)',
  'CONTINUE WHEN NOT chat.file_content_try(r.blob_id);
        UPDATE chat.file_transfer_storage_refs SET expired_at=now()'),
 ('chat.file_upload_cleanup_claim(integer,boolean)',
  'IF NOT pg_try_advisory_xact_lock\(hashtextextended\(''gugu:file-transfer:quota'',\s*0\)\) THEN RETURN; END IF;', ''),
 ('chat.file_upload_cleanup_claim(integer,boolean)', '\), tried AS \(',
  '), free AS MATERIALIZED (
        SELECT * FROM picked WHERE chat.file_content_try(NULL, picked.staging_key)
    ), tried AS ('),
 ('chat.file_upload_cleanup_claim(integer,boolean)', 'FROM picked p WHERE u\.staging_key', 'FROM free p WHERE u.staging_key'),
 ('chat.file_upload_cleanup_claim(integer,boolean)', 'FROM picked p;', 'FROM free p;'),
 ('chat.attachment_send(jsonb,jsonb)', 'FOR v_file IN SELECT f FROM',
  'IF v_count > 1 THEN PERFORM chat.file_send_lock(p_files); END IF;
    FOR v_file IN SELECT f FROM'),
 -- It reached the old lock through workspace_item_for.
 ('chat.workspace_delete_as(text,text)', 'v_item := chat\.workspace_item_for\(p_item_id, v_actor, true\);',
  'PERFORM chat.file_tree_lock(p_item_id);
    v_item := chat.workspace_item_for(p_item_id, v_actor, true);'),
 -- It deleted the receipt and only then, in file_managed_upload_closed, took the lock.
 ('chat_private.bot_api_upload_release(text,text)', 'DELETE FROM chat\.file_blob_uploads u',
  'PERFORM chat.file_content_lock(p_keys => ARRAY[p_key]);
    DELETE FROM chat.file_blob_uploads u');

DO $patch$
DECLARE
    target record; step record; definition text; patched text; fn regprocedure; acl aclitem[]; permission record;
BEGIN
    FOR target IN SELECT p.fn FROM file_quota_patch p GROUP BY p.fn ORDER BY min(p.step) LOOP
        fn := target.fn::regprocedure;
        SELECT pg_get_functiondef(fn), COALESCE(p.proacl, acldefault('f', p.proowner)) INTO definition, acl
          FROM pg_proc p WHERE p.oid = fn;
        INSERT INTO chat_private.file_quota_predecessor VALUES (target.fn, definition, acl);
        patched := definition;
        FOR step IN SELECT * FROM file_quota_patch p WHERE p.fn = target.fn ORDER BY p.step LOOP
            IF regexp_count(patched, step.expected) <> 1 THEN
                RAISE EXCEPTION '% matches % times in %; refusing a partial upgrade', step.expected,
                    regexp_count(patched, step.expected), target.fn;
            END IF;
            patched := regexp_replace(patched, step.expected, replace(step.replacement, '\', '\\'));
        END LOOP;
        EXECUTE patched;
        -- Replacing a function also invokes the installed API-close DDL guard: restore its EXECUTE grants.
        FOR permission IN SELECT grantee, bool_or(is_grantable) AS grantable
          FROM aclexplode(acl) WHERE privilege_type = 'EXECUTE' GROUP BY grantee LOOP
            EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO %s%s', fn,
              CASE WHEN permission.grantee = 0 THEN 'PUBLIC' ELSE quote_ident(pg_get_userbyid(permission.grantee)) END,
              CASE WHEN permission.grantable THEN ' WITH GRANT OPTION' ELSE '' END);
        END LOOP;
    END LOOP;
    IF EXISTS (SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
        WHERE n.nspname IN ('chat', 'chat_private', 'file_private', 'identity', 'files_api')
          AND p.prosrc LIKE '%gugu:file-transfer:quota%') THEN
        RAISE EXCEPTION 'A function still takes the installation-wide quota lock';
    END IF;
    -- The two writers that run as their caller reach the locks as that role.
    FOR permission IN SELECT DISTINCT a.grantee FROM pg_proc p, aclexplode(p.proacl) a
        WHERE p.oid IN ('chat.send_message_idempotent(text,text,text,text[],text,text,text,text,boolean,boolean,text,uuid,integer,text,uuid,boolean)'::regprocedure)
          AND a.privilege_type = 'EXECUTE' AND a.grantee <> p.proowner LOOP
        EXECUTE format('GRANT EXECUTE ON FUNCTION chat.file_content_lock(text[],uuid[],text[],text[],text[],text[],text[]) TO %I', pg_get_userbyid(permission.grantee));
    END LOOP;
    FOR permission IN SELECT DISTINCT a.grantee FROM pg_proc p, aclexplode(p.proacl) a
        WHERE p.oid = 'chat.attachment_send(jsonb,jsonb)'::regprocedure
          AND a.privilege_type = 'EXECUTE' AND a.grantee <> p.proowner LOOP
        EXECUTE format('GRANT EXECUTE ON FUNCTION chat.file_send_lock(jsonb) TO %I', pg_get_userbyid(permission.grantee));
    END LOOP;
END $patch$;

-- A download that adds a room's first reference is admitted like any reference, so it takes the content lock before
-- it locks the object; a download of bytes the room already holds queues behind no upload. It locks the reference
-- before the object, as whatever removes or re-owns a reference does (its charge takes the object's row).
DO $download$
DECLARE
    fn constant regprocedure := 'chat.file_transfer_issue_download(uuid,text,text,text,text,text,bigint)';
    expected constant text := 'SELECT \* INTO o FROM chat\.file_transfer_storage WHERE id=o\.id FOR SHARE;\s*'
        || 'PERFORM 1 FROM chat\.file_transfer_storage_refs WHERE storage_id=o\.id AND chat_id=g FOR UPDATE;';
    definition text; acl aclitem[]; permission record;
BEGIN
    SELECT pg_get_functiondef(fn), COALESCE(p.proacl, acldefault('f', p.proowner)) INTO definition, acl
      FROM pg_proc p WHERE p.oid = fn;
    INSERT INTO chat_private.file_quota_predecessor VALUES (fn::text, definition, acl);
    IF regexp_count(definition, expected) <> 1 THEN
        RAISE EXCEPTION 'Unexpected file_transfer_issue_download; refusing a partial upgrade';
    END IF;
    EXECUTE regexp_replace(definition, expected,
        'IF g IS NOT NULL AND NOT EXISTS(SELECT 1 FROM chat.file_transfer_storage_refs WHERE storage_id=o.id AND chat_id=g) THEN
        PERFORM chat.file_content_lock(p_blobs => ARRAY[o.blob_id], p_accounts => ARRAY[p_actor]);
    END IF;
    PERFORM 1 FROM chat.file_transfer_storage_refs WHERE storage_id=o.id AND chat_id=g FOR UPDATE;
    SELECT * INTO o FROM chat.file_transfer_storage WHERE id=o.id FOR SHARE;');
    FOR permission IN SELECT grantee, bool_or(is_grantable) AS grantable
      FROM aclexplode(acl) WHERE privilege_type = 'EXECUTE' GROUP BY grantee LOOP
        EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO %s%s', fn,
          CASE WHEN permission.grantee = 0 THEN 'PUBLIC' ELSE quote_ident(pg_get_userbyid(permission.grantee)) END,
          CASE WHEN permission.grantable THEN ' WITH GRANT OPTION' ELSE '' END);
    END LOOP;
END $download$;

-- Uploads: what the scope's ledger says is stored, plus what uploads still under way hold, read in one statement so
-- an upload settling meanwhile is counted once. Downloads keep their sum.
INSERT INTO chat_private.file_quota_predecessor
SELECT 'chat.file_transfer_usage(text,text,text)', pg_get_functiondef(p.oid), COALESCE(p.proacl, acldefault('f', p.proowner))
  FROM pg_proc p WHERE p.oid = 'chat.file_transfer_usage(text,text,text)'::regprocedure;
CREATE OR REPLACE FUNCTION chat.file_transfer_usage(p_kind text, p_scope text, p_id text) RETURNS bigint
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path TO '' AS $$
DECLARE held_bytes bigint; month_start date:=date_trunc('month',now() AT TIME ZONE 'UTC')::date;
BEGIN
    IF p_kind = 'upload' THEN
        -- @@@quota-live-holds - a released permit still says reserved/issued; the partial index reads only the
        -- holds before their release (file_transfer_reservations_upload_live_idx), never the whole ledger.
        RETURN (SELECT COALESCE(sum(greatest(0,r.bytes-r.actual_bytes)),0)
              FROM chat.file_transfer_reservations r
             WHERE r.kind = 'upload' AND r.state IN ('reserved','issued') AND (r.release_at IS NULL OR r.release_at>now())
               AND (p_scope = 'global' OR p_scope = 'account' AND r.account_id = p_id
                    OR p_scope = 'group' AND r.chat_id = p_id))
          + (SELECT COALESCE(sum(u.bytes),0) FROM chat.file_storage_usage u WHERE u.scope = p_scope AND u.scope_id = p_id);
    ELSIF p_kind = 'download' THEN
        SELECT COALESCE(sum(CASE WHEN r.state = 'settled' THEN
                   (SELECT COALESCE(sum(e.bytes),0) FROM chat.file_transfer_observations e
                     WHERE e.reservation_id=r.id AND e.observed_at >= month_start::timestamp AT TIME ZONE 'UTC')
                   ELSE greatest(r.bytes,r.actual_bytes) END),0)
          INTO held_bytes FROM chat.file_transfer_reservations r
         WHERE r.kind = 'download' AND r.state <> 'cancelled'
           AND (r.state = 'settled' OR r.created_at >= month_start::timestamp AT TIME ZONE 'UTC')
           AND (p_scope = 'global' OR p_scope = 'account' AND r.account_id = p_id
                OR p_scope = 'group' AND r.chat_id = p_id);
        RETURN held_bytes;
    END IF;
    RETURN 0;
END $$;
DO $grants$
DECLARE permission record;
BEGIN
    FOR permission IN SELECT a.grantee FROM chat_private.file_quota_predecessor p, aclexplode(p.acl) a
        WHERE p.identity = 'chat.file_transfer_usage(text,text,text)' AND a.privilege_type = 'EXECUTE' LOOP
        EXECUTE format('GRANT EXECUTE ON FUNCTION chat.file_transfer_usage(text,text,text) TO %s',
          CASE WHEN permission.grantee = 0 THEN 'PUBLIC' ELSE quote_ident(pg_get_userbyid(permission.grantee)) END);
    END LOOP;
END $grants$;

-- Every scope must answer what it answered before.
DO $reconcile$
DECLARE wrong record;
BEGIN
    SELECT b.scope, b.bytes, chat.file_transfer_usage('upload', b.scope, b.scope_id) AS now_bytes INTO wrong
      FROM file_usage_before b
     WHERE b.bytes IS DISTINCT FROM chat.file_transfer_usage('upload', b.scope, b.scope_id) LIMIT 1;
    IF FOUND THEN
        RAISE EXCEPTION 'Backfilled % usage is % bytes, the ledger summed %', wrong.scope, wrong.now_bytes, wrong.bytes;
    END IF;
END $reconcile$;
NOTIFY pgrst, 'reload schema';
