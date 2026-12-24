-- A refused-for-size transfer carries the limit it hit as a number, not only in its sentence: DETAIL is that limit in
-- bytes, and the attachments function answers it as `limit_bytes`, so a client shows the limit without reading English
-- (20261115170000 put the number in the message). Every RAISE with HINT file_transfer_too_large gets it.
SET LOCAL lock_timeout = '5s';

DO $limits$
DECLARE r record; definition text; patched text;
BEGIN
    FOR r IN SELECT * FROM (VALUES
        ('chat.file_managed_upload_prepare(text,text,bigint,text)',
         $old$chat.file_transfer_parameter(cfg,'file_max_bytes') USING HINT='file_transfer_too_large'$old$,
         $new$chat.file_transfer_parameter(cfg,'file_max_bytes') USING HINT='file_transfer_too_large',DETAIL=chat.file_transfer_parameter(cfg,'file_max_bytes')::text$new$),
        ('chat.attachment_declare(text,text,bigint,text,integer,integer,text)',
         $old$'declared size is outside the upload reservation' USING HINT='file_transfer_too_large'$old$,
         $new$'declared size is outside the upload reservation' USING HINT='file_transfer_too_large',DETAIL=up.max_bytes::text$new$),
        ('chat.file_upload_request(jsonb,text)',
         $old$w.size_bytes,most USING HINT='file_transfer_too_large'$old$,
         $new$w.size_bytes,most USING HINT='file_transfer_too_large',DETAIL=most::text$new$),
        ('chat_private.bot_api_file(text,jsonb,boolean)',
         $old$'A bot downloads files of at most 20 MB' USING HINT = 'file_transfer_too_large'$old$,
         $new$'A bot downloads files of at most 20 MB' USING HINT = 'file_transfer_too_large', DETAIL = (20 * 1024 * 1024)::text$new$)
    ) AS patches(signature,before_text,after_text)
    LOOP
        SELECT pg_get_functiondef(r.signature::regprocedure) INTO definition;
        -- Exactly one match, or the installed function is not the one this patch was written for.
        IF (length(definition)-length(replace(definition,r.before_text,'')))/length(r.before_text)<>1 THEN
            RAISE EXCEPTION 'Unexpected predecessor: %',r.signature;
        END IF;
        patched:=replace(definition,r.before_text,r.after_text);
        EXECUTE patched;
    END LOOP;
    -- No size refusal is left without its number.
    IF EXISTS (SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
               WHERE n.nspname IN ('chat','chat_private') AND p.prokind='f'
                 AND pg_get_functiondef(p.oid) ~ $re$HINT\s*=\s*'file_transfer_too_large'(?!\s*,\s*DETAIL)$re$) THEN
        RAISE EXCEPTION 'A file_transfer_too_large refusal has no DETAIL';
    END IF;
END $limits$;

-- The installation DDL guard closes replaced functions too; restore only their existing API grants.
GRANT EXECUTE ON FUNCTION chat.file_managed_upload_prepare(text,text,bigint,text),
    chat.attachment_declare(text,text,bigint,text,integer,integer,text),chat.file_upload_request(jsonb,text) TO authenticated;

NOTIFY pgrst,'reload schema';
