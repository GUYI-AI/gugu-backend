-- Rollback of 20261226183700_server_login_start_limit.sql: server_login_start is as it was before that release.
BEGIN;
SET LOCAL lock_timeout = '5s';
SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('gugu:foundation-install:v1', 0));
DO $order$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM gugu_install.releases WHERE version = '20261226183700_server_login_start_limit')
       OR EXISTS (SELECT 1 FROM gugu_install.releases WHERE version <> 'foundation-v1' AND version > '20261226183700_server_login_start_limit') THEN
        RAISE EXCEPTION '20261226183700_server_login_start_limit rollback requires its release and no later release';
    END IF;
END $order$;

CREATE OR REPLACE FUNCTION public.server_login_start(p_device_code_hash text, p_user_code text, p_machine jsonb, p_requester_ip text) RETURNS timestamp with time zone
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'identity', 'public'
    AS $$
declare
  v_expires timestamptz;
begin
  delete from identity.server_login_requests where expires_at < now() - interval '1 day';
  insert into identity.server_login_requests (device_code_hash, user_code, machine, requester_ip, via, machine_id)
  values (p_device_code_hash, p_user_code, coalesce(p_machine, '{}'::jsonb), p_requester_ip, 'tunnel',
          nullif(left(coalesce(p_machine ->> 'machine_id', ''), 200), ''))
  returning expires_at into v_expires;
  return v_expires;
end;
$$;
GRANT EXECUTE ON FUNCTION public.server_login_start(text, text, jsonb, text) TO service_role;

DELETE FROM gugu_install.releases WHERE version = '20261226183700_server_login_start_limit';
COMMIT;
