-- Run immediately after all three migrations, before resuming topic pin writes.
-- Use the same private working directory as the backup. Keep the after CSV
-- together with the before CSV for rollback.
\set ON_ERROR_STOP on

CREATE TEMP TABLE sidebar_topic_pin_backup (
  user_id text NOT NULL, scope text, topic_id text NOT NULL,
  was_pinned boolean NOT NULL, legacy_order bigint,
  PRIMARY KEY (user_id, topic_id)
);
\copy sidebar_topic_pin_backup FROM 'legacy-topic-pins-before.csv' CSV HEADER

CREATE TEMP VIEW sidebar_topic_pin_readback AS
SELECT before.user_id, before.topic_id, member.xmin::text AS member_xmin,
       coalesce(member.is_pinned, false) AS is_pinned,
       coalesce((setting.config -> 'pinnedTopicIds') @> jsonb_build_array(before.topic_id), false) AS legacy_still_present
FROM sidebar_topic_pin_backup before
LEFT JOIN chat.chat_members member
  ON member.user_id = before.user_id AND member.chat_id = before.topic_id
LEFT JOIN identity.user_settings setting
  ON setting.user_id = before.user_id AND setting.scope = before.scope;

BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;

SELECT count(*) AS sidebar_after_expected,
       count(*) FILTER (WHERE after.is_pinned) AS backed_up_pins_found,
       count(*) FILTER (WHERE NOT after.is_pinned) AS backed_up_pins_missing,
       count(*) FILTER (WHERE before.legacy_order IS NOT NULL AND after.legacy_still_present) AS eligible_legacy_remaining,
       (SELECT count(*)
        FROM chat.chat_members member
        JOIN chat.chats topic ON topic.id = member.chat_id AND topic.kind = 'topic'
        WHERE member.is_pinned) AS sidebar_after_actual
FROM sidebar_topic_pin_backup before
JOIN sidebar_topic_pin_readback after USING (user_id, topic_id);

\copy (SELECT user_id, topic_id, member_xmin, is_pinned FROM sidebar_topic_pin_readback ORDER BY user_id, topic_id) TO 'legacy-topic-pins-after.csv' CSV HEADER

COMMIT;
