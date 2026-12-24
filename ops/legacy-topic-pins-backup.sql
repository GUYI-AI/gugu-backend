-- With topic pin writes paused, run from a private working directory:
-- psql -X -v ON_ERROR_STOP=1 -f /path/to/ops/legacy-topic-pins-backup.sql
-- Keep the CSV as the pre-migration snapshot. It contains account and topic IDs.
\set ON_ERROR_STOP on

CREATE TEMP VIEW legacy_topic_pins AS
SELECT setting.user_id, setting.scope, item.value #>> '{}' AS topic_id,
       min(item.ordinality) AS legacy_order
FROM identity.user_settings setting
CROSS JOIN LATERAL jsonb_array_elements(
  CASE WHEN jsonb_typeof(setting.config -> 'pinnedTopicIds') = 'array'
       THEN setting.config -> 'pinnedTopicIds' ELSE '[]'::jsonb END
) WITH ORDINALITY AS item(value, ordinality)
WHERE setting.scope LIKE 'chat:%' AND jsonb_typeof(item.value) = 'string'
GROUP BY setting.user_id, setting.scope, item.value;

CREATE TEMP VIEW sidebar_topic_pin_backup AS
SELECT member.user_id, 'chat:' || topic.source_chat_id AS scope, member.chat_id AS topic_id,
       member.is_pinned AS was_pinned, legacy.legacy_order
FROM chat.chat_members member
JOIN chat.chats topic ON topic.id = member.chat_id AND topic.kind = 'topic'
LEFT JOIN legacy_topic_pins legacy
  ON legacy.user_id = member.user_id AND legacy.scope = 'chat:' || topic.source_chat_id
 AND legacy.topic_id = member.chat_id
WHERE member.is_pinned OR legacy.legacy_order IS NOT NULL;

BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;

SELECT count(*) FILTER (WHERE was_pinned) AS sidebar_before,
       count(*) FILTER (WHERE legacy_order IS NOT NULL) AS eligible_legacy,
       count(*) FILTER (WHERE was_pinned AND legacy_order IS NOT NULL) AS overlap,
       count(*) FILTER (WHERE NOT was_pinned) AS newly_pinned_expected,
       count(*) AS sidebar_after_expected,
       (SELECT count(*) FROM legacy_topic_pins) -
         count(*) FILTER (WHERE legacy_order IS NOT NULL) AS unresolved_legacy
FROM sidebar_topic_pin_backup;

\copy (SELECT * FROM sidebar_topic_pin_backup ORDER BY user_id, scope, topic_id) TO 'legacy-topic-pins-before.csv' CSV HEADER

COMMIT;
