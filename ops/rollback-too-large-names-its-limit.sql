-- Rollback of 20261219184000_too_large_names_its_limit: the size refusals it gave a DETAIL say their limit only in their
-- message again. The attachments function answers limit_bytes only when DETAIL holds the number, so it needs no rollback.
BEGIN;
SET LOCAL lock_timeout = '5s';
SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('gugu:foundation-install:v1', 0));
DO $order$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM gugu_install.releases WHERE version = '20261219184000_too_large_names_its_limit')
       OR EXISTS (SELECT 1 FROM gugu_install.releases WHERE version <> 'foundation-v1' AND version > '20261219184000_too_large_names_its_limit') THEN
        RAISE EXCEPTION '20261219184000_too_large_names_its_limit rollback requires its release and no later release';
    END IF;
END $order$;

DO $limits$
DECLARE r record; definition text;
BEGIN
    FOR r IN SELECT * FROM (VALUES
        ('chat.file_managed_upload_prepare(text,text,bigint,text)',
         $old$,DETAIL=chat.file_transfer_parameter(cfg,'file_max_bytes')::text$old$),
        ('chat.attachment_declare(text,text,bigint,text,integer,integer,text)', $old$,DETAIL=up.max_bytes::text$old$),
        ('chat.file_upload_request(jsonb,text)', $old$,DETAIL=most::text$old$),
        ('chat_private.bot_api_file(text,jsonb,boolean)', $old$, DETAIL = (20 * 1024 * 1024)::text$old$)
    ) AS patches(signature,added)
    LOOP
        SELECT pg_get_functiondef(r.signature::regprocedure) INTO definition;
        IF (length(definition)-length(replace(definition,r.added,'')))/length(r.added)<>1 THEN
            RAISE EXCEPTION 'Unexpected release state: %',r.signature;
        END IF;
        EXECUTE replace(definition,r.added,'');
    END LOOP;
END $limits$;

GRANT EXECUTE ON FUNCTION chat.file_managed_upload_prepare(text,text,bigint,text),
    chat.attachment_declare(text,text,bigint,text,integer,integer,text),chat.file_upload_request(jsonb,text) TO authenticated;
DELETE FROM gugu_install.releases WHERE version = '20261219184000_too_large_names_its_limit';
NOTIFY pgrst, 'reload schema';
COMMIT;
