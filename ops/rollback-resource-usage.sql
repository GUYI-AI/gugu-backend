-- Roll the policy overlay back first. Run under the installation owner.
BEGIN;
SET LOCAL lock_timeout='5s';
SET LOCAL search_path=pg_catalog;
SELECT pg_advisory_xact_lock(hashtextextended('gugu:foundation-install:v1',0));
DO $order$
BEGIN
  IF (SELECT max(version) FROM gugu_install.releases WHERE version<>'foundation-v1')
    IS DISTINCT FROM '20261231140000_resource_usage' THEN RAISE EXCEPTION 'Resource usage must be the latest release'; END IF;
  IF (SELECT prosrc FROM pg_proc WHERE oid='hooks.resource_policy(text)'::regprocedure)
      IS DISTINCT FROM $default$ SELECT '{}'::jsonb $default$ THEN
    RAISE EXCEPTION 'Roll the resource policy extension back first';
  END IF;
END $order$;
DROP TRIGGER users_resource_growth ON identity.users;
DROP TRIGGER friend_request_capacity ON identity.friend_requests;
DROP TRIGGER friendship_capacity ON identity.friendships;
DROP TRIGGER chats_resource_origin ON chat.chats;
DROP TRIGGER restored_membership_capacity ON identity.member_liveness;
DROP TRIGGER invitation_capacity ON chat.group_invitations;
DROP TRIGGER replacement_done ON chat_private.replacement_seats;
DO $restore$
DECLARE prior record;
BEGIN
  FOR prior IN SELECT * FROM chat_private.resource_predecessors LOOP
    IF prior.signature='max_members' THEN
      EXECUTE format('ALTER TABLE chat.chats ALTER COLUMN max_members SET DEFAULT %s',prior.definition);
    ELSE
      EXECUTE prior.definition;
      IF prior.callable THEN EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO authenticated',prior.signature); END IF;
    END IF;
  END LOOP;
END $restore$;
DROP FUNCTION chat.resource_usage(text,boolean,text,text[]);
DROP FUNCTION hooks.resource_policy(text),chat_private.resources(text),chat_private.resource_lock(jsonb,text),chat_private.resource_label(text),
  chat_private.resource_amount(bigint,text),chat_private.resource_message(jsonb,text,bigint,bigint,boolean),
  chat_private.check_resource(jsonb,text,bigint,bigint),chat_private.account_count(text,text,jsonb),
  chat_private.check_agent_growth(),chat_private.check_friend_growth(),chat_private.group_policy(chat.chats),
  chat_private.track_group_capacity(),chat_private.clean_replacement(),chat_private.reserve_group_replacement(text,text,text),
  chat_private.group_counts(text,text),chat_private.group_denial(text,text,boolean,text),
  chat_private.check_group_growth(text,text,boolean,text),chat_private.check_restored_memberships(),
  chat_private.invitation_capacity(),chat_private.resource_machines(jsonb,uuid),chat_private.file_meter(jsonb,text),
  chat_private.check_file_growth(text,text,bigint),chat_private.validate_file_size(text,bigint,bigint),
  chat_private.resource_row(jsonb,text,text,bigint,bigint,boolean)
;
DROP TABLE chat_private.group_origins,chat_private.resource_warnings,chat_private.replacement_seats,
  chat_private.resource_predecessors;
DELETE FROM gugu_install.releases WHERE version='20261231140000_resource_usage';
NOTIFY pgrst,'reload schema';
COMMIT;
