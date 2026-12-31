-- Scoped work queue. Only an installed policy can approve work.
-- Rollback: ops/rollback-managed-work.sql
SET LOCAL lock_timeout='5s';
CREATE TABLE managed_runtime.jobs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  operation_id uuid NOT NULL,
  account_id uuid NOT NULL REFERENCES managed_runtime.hosts(account_id),
  agent_id text NOT NULL REFERENCES managed_runtime.agents(agent_id),
  actor_id uuid NOT NULL,
  host_epoch bigint NOT NULL,
  agent_epoch bigint NOT NULL,
  chat_id text, message_id text,
  prompt text NOT NULL CHECK (length(prompt) BETWEEN 1 AND 65536),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  state text NOT NULL DEFAULT 'queued' CHECK(state IN ('queued','running','done','failed','cancelled')),
  claim_id uuid, expires_at timestamptz, result text,
  CHECK ((chat_id IS NULL) = (message_id IS NULL)),
  UNIQUE(agent_id,operation_id),
  UNIQUE(agent_id,chat_id,message_id)
);
ALTER TABLE managed_runtime.jobs ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON managed_runtime.jobs FROM PUBLIC, anon, authenticated, service_role;
CREATE INDEX managed_next ON managed_runtime.jobs(account_id,created_at,id) WHERE state='queued';
CREATE UNIQUE INDEX managed_running ON managed_runtime.jobs(account_id) WHERE state='running';
CREATE INDEX managed_actor_jobs ON managed_runtime.jobs(actor_id) WHERE state IN ('queued','running');
CREATE INDEX managed_run_log_time ON managed_runtime.jobs(account_id,created_at DESC,id);

CREATE FUNCTION managed_runtime.can_deliver(p_agent text,p_chat text,p_message text,p_actor uuid)
RETURNS boolean LANGUAGE sql STABLE SET search_path='' AS $$SELECT false$$;
CREATE FUNCTION managed_runtime.authorized(p_scope uuid,p_agent text,p_actor uuid,p_chat text)
RETURNS boolean LANGUAGE sql STABLE SET search_path='' AS $$SELECT false$$;

CREATE FUNCTION managed_runtime.valid(j managed_runtime.jobs) RETURNS boolean
LANGUAGE sql STABLE SET search_path='' AS $$
  SELECT EXISTS (
    SELECT FROM managed_runtime.hosts h JOIN managed_runtime.agents a USING(account_id)
    JOIN identity.users u ON u.id=a.agent_id AND u.owner_user_id=h.account_id::text AND u.device_id=h.device_id
    WHERE h.account_id=j.account_id AND a.agent_id=j.agent_id AND h.state='active' AND a.state='active'
      AND u.session_archived_at IS NULL AND identity.user_is_live(u.id) AND identity.account_is_enabled(j.actor_id)
      AND h.epoch=j.host_epoch AND a.epoch=j.agent_epoch
      AND managed_runtime.authorized(h.scope_id,a.agent_id,j.actor_id,j.chat_id)
      AND (j.chat_id IS NULL OR managed_runtime.can_deliver(a.agent_id,j.chat_id,j.message_id,j.actor_id))
  )
$$;

CREATE FUNCTION managed_runtime.enqueue(p_agent text,p_actor uuid,p_operation uuid,p_prompt text,
  p_chat text DEFAULT NULL,p_message text DEFAULT NULL)
RETURNS uuid LANGUAGE plpgsql SET search_path='' AS $$
DECLARE j managed_runtime.jobs; prior managed_runtime.jobs;
BEGIN
  SELECT a.account_id,a.epoch,h.epoch INTO STRICT j.account_id,j.agent_epoch,j.host_epoch
    FROM managed_runtime.agents a JOIN managed_runtime.hosts h USING(account_id) WHERE a.agent_id=p_agent;
  j.agent_id:=p_agent; j.actor_id:=p_actor; j.chat_id:=p_chat; j.message_id:=p_message;
  IF managed_runtime.valid(j) IS NOT TRUE THEN RAISE EXCEPTION 'work_not_allowed' USING ERRCODE='42501'; END IF;
  INSERT INTO managed_runtime.jobs(agent_id,actor_id,account_id,host_epoch,agent_epoch,operation_id,prompt,chat_id,message_id)
    VALUES(p_agent,p_actor,j.account_id,j.host_epoch,j.agent_epoch,p_operation,p_prompt,p_chat,p_message)
    ON CONFLICT DO NOTHING RETURNING id INTO j.id;
  IF j.id IS NOT NULL THEN RETURN j.id; END IF;
  SELECT * INTO prior FROM managed_runtime.jobs WHERE agent_id=p_agent AND operation_id=p_operation;
  IF NOT FOUND OR prior.actor_id<>p_actor OR prior.prompt<>p_prompt OR prior.chat_id IS DISTINCT FROM p_chat
    OR prior.message_id IS DISTINCT FROM p_message THEN RAISE EXCEPTION 'work_id_conflict'; END IF;
  RETURN prior.id;
END $$;

-- Serialize on the host, never reclaim uncertain side effects automatically.
CREATE FUNCTION managed_runtime.claim(p_account uuid) RETURNS jsonb
LANGUAGE plpgsql SET search_path='' AS $$
DECLARE h managed_runtime.hosts; j managed_runtime.jobs; now_at timestamptz:=clock_timestamp();
BEGIN
  UPDATE managed_runtime.hosts SET last_beat=clock_timestamp()
    WHERE account_id=p_account AND state='active' RETURNING * INTO STRICT h;
  UPDATE managed_runtime.jobs SET state='cancelled' WHERE account_id=p_account AND state='running'
      AND (expires_at<=clock_timestamp() OR NOT managed_runtime.valid(jobs));
  IF NOT EXISTS(SELECT FROM managed_runtime.jobs WHERE account_id=p_account AND state='running') THEN
    FOR j IN SELECT * FROM managed_runtime.jobs WHERE account_id=p_account AND state='queued'
      ORDER BY created_at,id LIMIT 32 FOR UPDATE SKIP LOCKED LOOP
      IF NOT managed_runtime.valid(j) THEN
        UPDATE managed_runtime.jobs SET state='cancelled' WHERE id=j.id;
        CONTINUE;
      END IF;
      UPDATE managed_runtime.jobs SET state='running',claim_id=gen_random_uuid(),expires_at=clock_timestamp()+interval '30 seconds'
        WHERE id=j.id RETURNING * INTO j;
      RETURN jsonb_build_object('epoch',h.epoch,'command',jsonb_build_object('id',j.id,'claim_id',j.claim_id,
         'agent_id',j.agent_id,'kind','run','payload',jsonb_build_object('prompt',j.prompt),'ttl_ms',30000));
    END LOOP;
  END IF;
  RETURN jsonb_build_object('epoch',h.epoch,'command',NULL);
END $$;

CREATE FUNCTION managed_runtime.require_job(p_account uuid,p_epoch bigint,p_id uuid,p_claim uuid)
RETURNS managed_runtime.jobs LANGUAGE plpgsql SET search_path='' AS $$
DECLARE j managed_runtime.jobs;
BEGIN
  PERFORM 1 FROM managed_runtime.hosts WHERE account_id=p_account AND epoch=p_epoch AND state='active' FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'host_revoked' USING ERRCODE='42501'; END IF;
  SELECT * INTO j FROM managed_runtime.jobs WHERE id=p_id AND account_id=p_account AND host_epoch=p_epoch
    AND claim_id=p_claim AND state='running' FOR UPDATE;
  IF NOT FOUND OR j.expires_at<=clock_timestamp() OR NOT managed_runtime.valid(j) THEN
    RAISE EXCEPTION 'work_revoked' USING ERRCODE='42501';
  END IF;
  RETURN j;
END $$;

CREATE FUNCTION managed_runtime.renew(p_account uuid,p_epoch bigint,p_id uuid,p_claim uuid)
RETURNS jsonb LANGUAGE plpgsql SET search_path='' AS $$
BEGIN
  PERFORM managed_runtime.require_job(p_account,p_epoch,p_id,p_claim);
  UPDATE managed_runtime.jobs SET expires_at=clock_timestamp()+interval '30 seconds' WHERE id=p_id;
  RETURN jsonb_build_object('epoch',p_epoch,'ttl_ms',30000);
END $$;
REVOKE ALL ON ALL FUNCTIONS IN SCHEMA managed_runtime FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION managed_runtime.hide_account(text) TO authenticated;
