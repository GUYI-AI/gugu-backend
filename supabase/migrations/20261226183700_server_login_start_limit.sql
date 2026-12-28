-- server-login/start takes 30 requests in ten minutes from one source, an IPv4 address or an IPv6 /64. Requests whose address is unknown share one such allowance. Requests a signed-in desktop makes
-- (server_login_grant) are not counted. Rollback in ops/rollback-server-login-start-limit.sql.
SET LOCAL lock_timeout = '5s';

CREATE OR REPLACE FUNCTION public.server_login_start(p_device_code_hash text, p_user_code text, p_machine jsonb, p_requester_ip text) RETURNS timestamp with time zone
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'identity', 'public'
    AS $$
declare
  v_expires timestamptz;
  v_address inet;
  v_source inet;
begin
  if pg_input_is_valid(p_requester_ip, 'inet') then
    v_address := p_requester_ip::inet;
    -- one IPv4 address, or the /64 an IPv6 host picks its addresses from
    v_source := network(set_masklen(v_address, case when family(v_address) = 4 then 32
      when v_address << inet '::ffff:0:0/96' then 128 else 64 end));
  end if;
  -- counted and inserted one at a time for each source
  perform pg_advisory_xact_lock(hashtextextended('gugu-server-login-start:' || coalesce(v_source::text, ''), 0));
  delete from identity.server_login_requests where expires_at < now() - interval '1 day';
  if (select count(*) from identity.server_login_requests r
       where r.via = 'tunnel' and r.created_at > clock_timestamp() - interval '10 minutes'
         and case when pg_input_is_valid(r.requester_ip, 'inet') then coalesce(r.requester_ip::inet <<= v_source, false)
                  else v_source is null end) >= 30 then
    raise sqlstate 'PT429' using message = 'server_login_start: too many requests from this address';
  end if;
  insert into identity.server_login_requests (device_code_hash, user_code, machine, requester_ip, via, machine_id)
  values (p_device_code_hash, p_user_code, coalesce(p_machine, '{}'::jsonb), p_requester_ip, 'tunnel',
          nullif(left(coalesce(p_machine ->> 'machine_id', ''), 200), ''))
  returning expires_at into v_expires;
  return v_expires;
end;
$$;
-- Replacing a function takes the right to call it away (gg_revoke_public_execute_on_functions).
GRANT EXECUTE ON FUNCTION public.server_login_start(text, text, jsonb, text) TO service_role;
