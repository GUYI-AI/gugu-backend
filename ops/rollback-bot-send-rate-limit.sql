BEGIN;
SET LOCAL lock_timeout = '5s';
SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('gugu:foundation-install:v1', 0));
DO $order$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM gugu_install.releases WHERE version = '20261225020000_bot_send_rate_limit')
       OR EXISTS (SELECT 1 FROM gugu_install.releases WHERE version <> 'foundation-v1' AND version > '20261225020000_bot_send_rate_limit') THEN
        RAISE EXCEPTION '20261225020000_bot_send_rate_limit rollback requires its release and no later release';
    END IF;
END $order$;

DO $call$
DECLARE
    def text := pg_get_functiondef('chat.bot_api_call(text,text,jsonb)'::regprocedure);
    prefix constant text := 'COALESCE(chat_private.bot_api_send_limit(v_bot), ';
    patch record;
BEGIN
    FOR patch IN SELECT * FROM (VALUES
        ('chat_private.bot_api_send_message(v_bot, COALESCE(p_args, ''{}''::jsonb))'),
        ('chat_private.bot_api_send_document(v_bot, COALESCE(p_args, ''{}''::jsonb))'),
        ('chat_private.bot_api_upload(v_bot)')
    ) AS sends(call)
    LOOP
        IF (length(def) - length(replace(def, prefix || patch.call || ')', ''))) / length(prefix || patch.call || ')') <> 1 THEN
            RAISE EXCEPTION 'Unexpected successor: chat.bot_api_call';
        END IF;
        def := replace(def, prefix || patch.call || ')', patch.call);
    END LOOP;
    EXECUTE def;
END $call$;

DROP FUNCTION chat_private.bot_api_send_limit(text);

DELETE FROM gugu_install.releases WHERE version = '20261225020000_bot_send_rate_limit';
COMMIT;
