-- Put back what 20261226185500_drop_retired_tables dropped. Stops unless it is the latest release.
-- The tables come back empty: their rows are not restored here. A layer that added its own policies or grants to
-- them has to add them again.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL search_path = pg_catalog;
SELECT pg_advisory_xact_lock(hashtextextended('gugu:foundation-install:v1', 0));
DO $order$
BEGIN
    IF (SELECT max(version) FROM gugu_install.releases WHERE version <> 'foundation-v1')
        IS DISTINCT FROM '20261226185500_drop_retired_tables' THEN
        RAISE EXCEPTION 'Retired table rollback requires its release and no later release';
    END IF;
END $order$;

-- The foreign keys below block writers of these. Take them together, before the first change.
LOCK TABLE identity.users, identity.gugu_devices, chat.chats, chat.workspace_items IN SHARE ROW EXCLUSIVE MODE;

CREATE TABLE chat.catch_up_summaries (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    owner_user_id text NOT NULL,
    scope_chat_id text,
    status text DEFAULT 'pending'::text NOT NULL,
    window_since timestamp with time zone,
    total_count integer DEFAULT 0 NOT NULL,
    agents_active jsonb DEFAULT '[]'::jsonb NOT NULL,
    overview jsonb DEFAULT '[]'::jsonb NOT NULL,
    outputs jsonb DEFAULT '[]'::jsonb NOT NULL,
    mentions jsonb DEFAULT '[]'::jsonb NOT NULL,
    pending jsonb DEFAULT '[]'::jsonb NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT catch_up_summaries_status_check CHECK ((status = ANY (ARRAY['pending'::text, 'generating'::text, 'ready'::text, 'failed'::text])))
);

ALTER TABLE chat.catch_up_summaries OWNER TO postgres;

CREATE TABLE chat.file_device_revisions_retired (
    item_id uuid NOT NULL,
    version integer NOT NULL,
    host_device_id text,
    host_project_id text NOT NULL,
    relative_path text NOT NULL,
    sha256 text NOT NULL,
    size_bytes bigint NOT NULL,
    file_name text NOT NULL,
    content_type text NOT NULL,
    CONSTRAINT file_device_revisions_content_type_check CHECK ((content_type <> ''::text)),
    CONSTRAINT file_device_revisions_file_name_check CHECK ((file_name <> ''::text)),
    CONSTRAINT file_device_revisions_relative_path_check CHECK (((length(relative_path) >= 1) AND (length(relative_path) <= 4096) AND (relative_path !~ '(^/|//|/$|:|\\|[[:cntrl:]]|(^|/)\.\.?(/|$))'::text))),
    CONSTRAINT file_device_revisions_sha256_check CHECK ((sha256 ~ '^[0-9a-f]{64}$'::text)),
    CONSTRAINT file_device_revisions_size_bytes_check CHECK ((size_bytes >= 0)),
    CONSTRAINT file_device_revisions_version_check CHECK ((version > 0))
);

ALTER TABLE chat.file_device_revisions_retired OWNER TO postgres;

CREATE TABLE chat.legacy_attachment_adoptions (
    message_id text NOT NULL,
    content text NOT NULL,
    storage_object_name text NOT NULL,
    outcome text NOT NULL,
    blob_id uuid,
    blob_created boolean NOT NULL,
    item_id uuid,
    item_created boolean NOT NULL,
    adopted_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT legacy_attachment_adoptions_outcome_check CHECK ((outcome = ANY (ARRAY['file'::text, 'whisper_blob'::text, 'deleted_file'::text])))
);

ALTER TABLE chat.legacy_attachment_adoptions OWNER TO postgres;

CREATE TABLE chat.workspace_name_migrations (
    item_id uuid NOT NULL,
    chat_id text NOT NULL,
    old_filename text NOT NULL,
    new_filename text NOT NULL,
    normalized boolean NOT NULL,
    deduplicated boolean NOT NULL,
    reserved boolean DEFAULT false NOT NULL,
    migrated_at timestamp with time zone DEFAULT now() NOT NULL
);

ALTER TABLE chat.workspace_name_migrations OWNER TO postgres;

COMMENT ON TABLE chat.workspace_name_migrations IS '改过名的行:20261016012659 子文件夹迁移(规范化、同名去重、根上让出「附件」),20261016035700 起看不见的字符按 Default_Ignorable_Code_Point 去(chat.workspace_renormalize_names)。一行一个条目,old_filename 是最早的原名。只给服务端看。回退:filename 仍等于 new_filename 的行改回 old_filename。';

CREATE TABLE identity.connection_legacy_functions (
    signature text NOT NULL,
    original_oid oid NOT NULL,
    definition text NOT NULL,
    definition_sha256 text NOT NULL,
    original_acl aclitem[],
    original_owner oid NOT NULL,
    original_attributes jsonb NOT NULL,
    captured_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    CONSTRAINT connection_legacy_functions_check CHECK ((definition_sha256 = encode(sha256(convert_to(definition, 'UTF8'::name)), 'hex'::text))),
    CONSTRAINT connection_legacy_functions_definition_sha256_check CHECK ((definition_sha256 ~ '^[0-9a-f]{64}$'::text))
);

ALTER TABLE identity.connection_legacy_functions OWNER TO postgres;

ALTER TABLE ONLY chat.catch_up_summaries
    ADD CONSTRAINT catch_up_summaries_pkey PRIMARY KEY (id);

ALTER TABLE ONLY chat.file_device_revisions_retired
    ADD CONSTRAINT file_device_revisions_pkey PRIMARY KEY (item_id, version);

ALTER TABLE ONLY chat.legacy_attachment_adoptions
    ADD CONSTRAINT legacy_attachment_adoptions_pkey PRIMARY KEY (message_id);

ALTER TABLE ONLY chat.workspace_name_migrations
    ADD CONSTRAINT workspace_name_migrations_pkey PRIMARY KEY (item_id);

ALTER TABLE ONLY identity.connection_legacy_functions
    ADD CONSTRAINT connection_legacy_functions_pkey PRIMARY KEY (signature);

CREATE INDEX idx_catch_up_summaries_owner_created ON chat.catch_up_summaries USING btree (owner_user_id, created_at DESC);

ALTER TABLE ONLY chat.catch_up_summaries
    ADD CONSTRAINT catch_up_summaries_owner_user_id_fk FOREIGN KEY (owner_user_id) REFERENCES identity.users(id) ON DELETE CASCADE;

ALTER TABLE ONLY chat.catch_up_summaries
    ADD CONSTRAINT catch_up_summaries_scope_chat_id_fkey FOREIGN KEY (scope_chat_id) REFERENCES chat.chats(id) ON DELETE CASCADE;

ALTER TABLE ONLY chat.file_device_revisions_retired
    ADD CONSTRAINT file_device_revisions_host_device_id_fkey FOREIGN KEY (host_device_id) REFERENCES identity.gugu_devices(device_id) ON DELETE SET NULL;

ALTER TABLE ONLY chat.file_device_revisions_retired
    ADD CONSTRAINT file_device_revisions_item_id_fkey FOREIGN KEY (item_id) REFERENCES chat.workspace_items(id) ON DELETE CASCADE;

ALTER TABLE chat.catch_up_summaries ENABLE ROW LEVEL SECURITY;

ALTER TABLE chat.file_device_revisions_retired ENABLE ROW LEVEL SECURITY;

ALTER TABLE chat.legacy_attachment_adoptions ENABLE ROW LEVEL SECURITY;

ALTER TABLE chat.workspace_name_migrations ENABLE ROW LEVEL SECURITY;

ALTER TABLE identity.connection_legacy_functions ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE chat.catch_up_summaries FROM PUBLIC, anon, authenticated, service_role;

REVOKE ALL ON TABLE chat.file_device_revisions_retired FROM PUBLIC, anon, authenticated, service_role;

REVOKE ALL ON TABLE chat.legacy_attachment_adoptions FROM PUBLIC, anon, authenticated, service_role;

REVOKE ALL ON TABLE chat.workspace_name_migrations FROM PUBLIC, anon, authenticated, service_role;

REVOKE ALL ON TABLE identity.connection_legacy_functions FROM PUBLIC, anon, authenticated, service_role;

GRANT SELECT,DELETE ON TABLE chat.catch_up_summaries TO authenticated;

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE chat.catch_up_summaries TO service_role;

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE chat.workspace_name_migrations TO service_role;

-- A policy statement locks every sign-in table: it goes last, and the first one polls instead of queueing.
DO $lock$
DECLARE
    give_up constant timestamptz := clock_timestamp() + interval '10 seconds';
BEGIN
    SET LOCAL lock_timeout = '40ms';
    LOOP
        BEGIN
            CREATE POLICY catch_up_summaries_delete_own ON chat.catch_up_summaries FOR DELETE TO authenticated USING ((owner_user_id = ( SELECT (auth.uid())::text AS uid)));
            EXIT;
        EXCEPTION WHEN lock_not_available THEN
            IF clock_timestamp() >= give_up THEN RAISE; END IF;
        END;
        PERFORM pg_sleep(0.03);
    END LOOP;
END $lock$;
CREATE POLICY catch_up_summaries_select_own ON chat.catch_up_summaries FOR SELECT TO authenticated USING ((owner_user_id = ( SELECT (auth.uid())::text AS uid)));

DELETE FROM gugu_install.releases WHERE version = '20261226185500_drop_retired_tables';
NOTIFY pgrst, 'reload schema';
COMMIT;
