-- Non-interactive principals and scoped execution. No capability is installed here.
-- Rollback: ops/rollback-managed-runtime.sql
SET LOCAL lock_timeout = '5s';
CREATE SCHEMA managed_runtime;
REVOKE ALL ON SCHEMA managed_runtime FROM PUBLIC, anon, authenticated, service_role;
ALTER DEFAULT PRIVILEGES IN SCHEMA managed_runtime REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;

CREATE TABLE managed_runtime.hosts (
  account_id uuid PRIMARY KEY REFERENCES auth.users(id) ON DELETE RESTRICT,
  scope_id uuid NOT NULL,
  device_id text NOT NULL UNIQUE,
  machine_id text NOT NULL CHECK (length(btrim(machine_id)) BETWEEN 1 AND 255),
  state text NOT NULL DEFAULT 'active' CHECK (state IN ('active','paused','retired')),
  epoch bigint NOT NULL DEFAULT 1 CHECK (epoch > 0),
  last_beat timestamptz,
  UNIQUE(scope_id,machine_id),
  UNIQUE(scope_id,account_id),
  FOREIGN KEY (device_id) REFERENCES identity.gugu_devices(device_id) DEFERRABLE INITIALLY DEFERRED
);
CREATE TABLE managed_runtime.agents (
  agent_id text PRIMARY KEY REFERENCES identity.users(id) ON DELETE RESTRICT,
  account_id uuid NOT NULL REFERENCES managed_runtime.hosts(account_id),
  state text NOT NULL DEFAULT 'active' CHECK (state IN ('active','paused')),
  epoch bigint NOT NULL DEFAULT 1 CHECK(epoch > 0)
);
CREATE INDEX managed_host_agents ON managed_runtime.agents(account_id);
ALTER TABLE managed_runtime.hosts ENABLE ROW LEVEL SECURITY;
ALTER TABLE managed_runtime.agents ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON ALL TABLES IN SCHEMA managed_runtime FROM PUBLIC, anon, authenticated, service_role;

-- A runtime never signs in. This also rules out interactive linking to it.
CREATE FUNCTION managed_runtime.refuse_session() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
BEGIN
  IF EXISTS (SELECT FROM managed_runtime.hosts h WHERE h.account_id=NEW.user_id) THEN
    RAISE EXCEPTION 'noninteractive_identity' USING ERRCODE='42501';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER managed_runtime_no_session BEFORE INSERT OR UPDATE OF user_id ON auth.sessions
  FOR EACH ROW EXECUTE FUNCTION managed_runtime.refuse_session();

CREATE FUNCTION managed_runtime.hide_account(p_id text) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path='' AS $$
  SELECT EXISTS (SELECT FROM managed_runtime.hosts h WHERE h.account_id::text=p_id)
$$;
CREATE UNIQUE INDEX managed_account_text ON managed_runtime.hosts((account_id::text));
CREATE POLICY runtime_not_a_contact ON identity.users AS RESTRICTIVE FOR SELECT TO authenticated
  USING (NOT managed_runtime.hide_account(id));

CREATE FUNCTION managed_runtime.no_host_seat() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
BEGIN
  IF managed_runtime.hide_account(NEW.user_id) THEN
    RAISE EXCEPTION 'noninteractive_identity' USING ERRCODE='42501';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER no_runtime_seat BEFORE INSERT OR UPDATE OF user_id ON chat.chat_members
  FOR EACH ROW EXECUTE FUNCTION managed_runtime.no_host_seat();

-- A missing session is normally trusted only for a server-signed subject.
-- Neither that branch nor a previously signed token may act as a managed host.
DO $guard$
DECLARE src text := pg_get_functiondef('identity.account_session_is_valid(uuid,text)'::regprocedure);
  old constant text := 'IF NOT identity.account_is_enabled(p_account) THEN';
BEGIN
  IF strpos(src,old)=0 THEN RAISE EXCEPTION 'unexpected account session gate'; END IF;
  EXECUTE replace(src,old,'IF managed_runtime.hide_account(p_account::text) OR NOT identity.account_is_enabled(p_account) THEN');
END $guard$;
GRANT EXECUTE ON FUNCTION identity.account_session_is_valid(uuid,text) TO service_role;

-- Internal only. A trusted extension must reserve capacity and approve pairing BEFORE calling.
-- No existing personal account, hostname, hardware ID or heartbeat can designate an owner.
CREATE FUNCTION managed_runtime.new_host(p_scope uuid,p_machine text,p_label text,p_via text)
RETURNS managed_runtime.hosts LANGUAGE plpgsql SET search_path='' AS $$
DECLARE principal uuid:=gen_random_uuid(); endpoint text:=gen_random_uuid()::text; h managed_runtime.hosts;
BEGIN
  IF p_scope IS NULL OR p_via IS NULL OR p_via NOT IN ('local','ssh','tunnel','cloud')
     OR coalesce(length(btrim(p_label)),0) NOT BETWEEN 1 AND 80 THEN RAISE EXCEPTION 'invalid_host'; END IF;
  INSERT INTO auth.users(id,raw_app_meta_data,raw_user_meta_data,created_at,updated_at)
    VALUES(principal,'{"gugu_account_kind":"managed_runtime"}','{"display_name":"Managed runtime"}',now(),now());
  INSERT INTO managed_runtime.hosts(account_id,scope_id,device_id,machine_id)
    VALUES(principal,p_scope,endpoint,p_machine) RETURNING * INTO h;
  IF p_via IN ('ssh','tunnel') THEN
    INSERT INTO identity.gugu_server_enrollments(user_id,machine_id,via) VALUES(principal,p_machine,p_via);
  END IF;
  INSERT INTO identity.gugu_devices(device_id,user_id,machine_id,label,hostname,platform,status,capabilities)
    VALUES(endpoint,principal,p_machine,btrim(p_label),'managed','managed','offline',
      jsonb_build_object('host_kind',CASE WHEN p_via IN ('ssh','tunnel') THEN 'server' ELSE 'desktop' END));
  RETURN h;
END $$;

CREATE FUNCTION managed_runtime.new_agent(p_account uuid,p_name text)
RETURNS text LANGUAGE plpgsql SET search_path='' AS $$
DECLARE h managed_runtime.hosts; k text:=gen_random_uuid()::text;
BEGIN
  SELECT * INTO STRICT h FROM managed_runtime.hosts WHERE account_id=p_account AND state='active' FOR UPDATE;
  IF coalesce(length(btrim(p_name)),0) NOT BETWEEN 1 AND 80 THEN RAISE EXCEPTION 'invalid_agent'; END IF;
  INSERT INTO identity.users(id,type,display_name,owner_user_id,device_id,inherit_memory)
    VALUES(k,'agent',btrim(p_name),h.account_id::text,h.device_id,false);
  INSERT INTO managed_runtime.agents(agent_id,account_id) VALUES(k,h.account_id);
  PERFORM hooks.agent_born(k,NULL);
  RETURN k;
END $$;

REVOKE ALL ON ALL FUNCTIONS IN SCHEMA managed_runtime FROM PUBLIC, anon, authenticated, service_role;
-- A policy invokes this function by OID. The private schema stays inaccessible.
GRANT EXECUTE ON FUNCTION managed_runtime.hide_account(text) TO authenticated;
