-- Takes 20261226190400_bot_updates_recipients back: a bot's messages no longer say whom they are for.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL search_path = pg_catalog;
SELECT pg_advisory_xact_lock(hashtextextended('gugu:foundation-install:v1', 0));
DO $order$
BEGIN
    IF (SELECT max(version) FROM gugu_install.releases WHERE version <> 'foundation-v1')
        IS DISTINCT FROM '20261226190400_bot_updates_recipients' THEN
        RAISE EXCEPTION 'Rollback requires 20261226190400_bot_updates_recipients as the latest release';
    END IF;
END $order$;

DO $edit$
DECLARE def text := pg_get_functiondef('chat_private.bot_api_message(jsonb,text)'::regprocedure);
    added constant text := $added$        'to_user_ids', COALESCE((SELECT jsonb_agg(CASE WHEN t.id = '*' THEN to_jsonb(t.id)
                                     ELSE chat_private.bot_api_person(t.id, NULL, NULL, (v_names->t.id->>'gugu_number')::integer)->'id' END
                                     ORDER BY t.ord)
                                   FROM jsonb_array_elements_text(CASE WHEN jsonb_typeof(p_row->'to_user_ids') = 'array' THEN p_row->'to_user_ids' ELSE '[]' END)
                                        WITH ORDINALITY t(id, ord)
                                  WHERE t.id = '*' OR v_names ? t.id), '[]'),
$added$;
BEGIN
    IF length(def) - length(replace(def, added, '')) <> length(added) THEN
        RAISE EXCEPTION 'Unexpected chat_private.bot_api_message definition';
    END IF;
    EXECUTE replace(def, added, '');
END $edit$;

DELETE FROM gugu_install.releases WHERE version = '20261226190400_bot_updates_recipients';
COMMIT;
