-- A friend limit can be the other person's. check_friend_growth counts both sides, and its sentence speaks to "you":
-- someone with no friends who asked a person with a full list was told their own list was full and to delete some.
-- The caller's side is checked first and keeps that sentence; a full list on the other side is said as theirs,
-- without its numbers.
-- Rollback: ops/rollback-friend-limit-other-side.sql.
SET LOCAL lock_timeout='5s';

CREATE OR REPLACE FUNCTION chat_private.check_friend_growth() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE a text; b text; who text; p jsonb; n bigint; me text := auth.uid()::text;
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
  FOREACH who IN ARRAY CASE WHEN me=b THEN ARRAY[b,a] ELSE ARRAY[a,b] END LOOP
    p:=chat_private.resources(who);
    IF p->'limits'->>'friends' IS NOT NULL THEN
      n:=chat_private.account_count('friends',who,p);
      IF who<>me AND n>=(p->'limits'->>'friends')::bigint AND NOT coalesce((p->'observe') ? 'friends',false) THEN
        RAISE EXCEPTION USING MESSAGE='对方好友已到上限，暂时无法添加。', HINT='resource_limit';
      END IF;
      PERFORM chat_private.check_resource(p,'friends',n);
    END IF;
  END LOOP;
  RETURN NEW;
END $$;
