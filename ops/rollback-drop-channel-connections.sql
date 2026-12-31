-- Put back what 20270101001100_drop_channel_connections dropped. Stops unless it is the latest release.
-- The table comes back empty: its rows are not restored here. A layer that added its own policies or grants to it has to
-- add them again.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL search_path = pg_catalog;
SELECT pg_advisory_xact_lock(hashtextextended('gugu:foundation-install:v1', 0));
DO $order$
BEGIN
    IF (SELECT max(version) FROM gugu_install.releases WHERE version <> 'foundation-v1')
        IS DISTINCT FROM '20270101001100_drop_channel_connections' THEN
        RAISE EXCEPTION 'Channel connection rollback requires its release and no later release';
    END IF;
END $order$;

-- The foreign keys below block writers of this.
LOCK TABLE identity.users IN SHARE ROW EXCLUSIVE MODE;

CREATE TABLE chat.channel_connections (
    user_id text NOT NULL,
    kind text NOT NULL,
    account_label text,
    agent_id text,
    is_default boolean DEFAULT false NOT NULL,
    secret text NOT NULL,
    connected_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT channel_connections_kind_check CHECK ((kind = ANY (ARRAY['wechat'::text, 'feishu'::text, 'dingtalk'::text, 'telegram'::text])))
);
ALTER TABLE ONLY chat.channel_connections
    ADD CONSTRAINT channel_connections_pkey PRIMARY KEY (user_id, kind);
CREATE UNIQUE INDEX channel_connections_one_default ON chat.channel_connections USING btree (user_id) WHERE is_default;
ALTER TABLE ONLY chat.channel_connections
    ADD CONSTRAINT channel_connections_agent_id_fkey FOREIGN KEY (agent_id) REFERENCES identity.users(id) ON DELETE SET NULL;
ALTER TABLE ONLY chat.channel_connections
    ADD CONSTRAINT channel_connections_user_id_fkey FOREIGN KEY (user_id) REFERENCES identity.users(id) ON DELETE CASCADE;
ALTER TABLE chat.channel_connections OWNER TO postgres;
ALTER TABLE chat.channel_connections ENABLE ROW LEVEL SECURITY;
GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE chat.channel_connections TO service_role;

DELETE FROM gugu_install.releases WHERE version = '20270101001100_drop_channel_connections';
NOTIFY pgrst, 'reload schema';
COMMIT;
