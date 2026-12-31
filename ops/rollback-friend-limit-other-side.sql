-- Takes 20270101000800_friend_limit_other_side back: a full list on either side is again said as the caller's own.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL search_path = pg_catalog;
SELECT pg_advisory_xact_lock(hashtextextended('gugu:foundation-install:v1', 0));
DO $order$
BEGIN
    IF (SELECT max(version) FROM gugu_install.releases WHERE version <> 'foundation-v1')
        IS DISTINCT FROM '20270101000800_friend_limit_other_side' THEN
        RAISE EXCEPTION 'Rollback requires 20270101000800_friend_limit_other_side as the latest release';
    END IF;
END $order$;

CREATE OR REPLACE FUNCTION chat_private.check_friend_growth() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE a text; b text; who text; p jsonb;
BEGIN
  IF TG_TABLE_NAME='friend_requests' THEN
    IF NEW.status<>'pending' THEN RETURN NEW; END IF;
    a:=least(NEW.sender_id,NEW.receiver_id); b:=greatest(NEW.sender_id,NEW.receiver_id);
  ELSE
    a:=NEW.user_a_id; b:=NEW.user_b_id;
  END IF;
  IF (SELECT count(*) FROM identity.users WHERE id IN (a,b) AND type='human')<>2 THEN RETURN NEW; END IF;
  FOREACH who IN ARRAY ARRAY[a,b] LOOP
    PERFORM pg_advisory_xact_lock(hashtextextended('resource:friends:'||who,0));
  END LOOP;
  IF EXISTS(SELECT FROM identity.friendships WHERE user_a_id=a AND user_b_id=b) THEN RETURN NEW; END IF;
  FOREACH who IN ARRAY ARRAY[a,b] LOOP
    p:=chat_private.resources(who);
    IF p->'limits'->>'friends' IS NOT NULL THEN
      PERFORM chat_private.check_resource(p,'friends',chat_private.account_count('friends',who,p));
    END IF;
  END LOOP;
  RETURN NEW;
END $$;

DELETE FROM gugu_install.releases WHERE version = '20270101000800_friend_limit_other_side';
COMMIT;
