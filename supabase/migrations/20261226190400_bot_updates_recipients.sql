-- A message a bot receives says whom it is for. Until now the only trace was a text_mention entity, which needs
-- "@name" in the text: a message addressed by its recipients alone, or to everyone, looked like talk among others and
-- a bot that answers what names it stayed silent. chat_private.bot_api_message adds `to_user_ids`, the message's own
-- recipients under the name sendMessage takes them: user ids as Message.from has them, "*" for everyone, [] for none named
-- (a reply to another member's message is for its author whatever this holds).
-- Rollback: ops/rollback-bot-updates-recipients.sql.
SET LOCAL lock_timeout = '5s';

DO $message$
DECLARE
    def text := pg_get_functiondef('chat_private.bot_api_message(jsonb,text)'::regprocedure);
    anchor constant text := E'        ''content'', p_row->>''content'', ''content_type'', p_row->>''content_type'',\n';
BEGIN
    IF length(def) - length(replace(def, anchor, '')) <> length(anchor) THEN
        RAISE EXCEPTION 'Unexpected chat_private.bot_api_message definition';
    END IF;
    EXECUTE replace(def, anchor, anchor || $added$        'to_user_ids', COALESCE((SELECT jsonb_agg(CASE WHEN t.id = '*' THEN to_jsonb(t.id)
                                     ELSE chat_private.bot_api_person(t.id, NULL, NULL, (v_names->t.id->>'gugu_number')::integer)->'id' END
                                     ORDER BY t.ord)
                                   FROM jsonb_array_elements_text(CASE WHEN jsonb_typeof(p_row->'to_user_ids') = 'array' THEN p_row->'to_user_ids' ELSE '[]' END)
                                        WITH ORDINALITY t(id, ord)
                                  WHERE t.id = '*' OR v_names ? t.id), '[]'),
$added$);
END $message$;
REVOKE ALL ON FUNCTION chat_private.bot_api_message(jsonb, text) FROM PUBLIC, anon, authenticated, service_role;
