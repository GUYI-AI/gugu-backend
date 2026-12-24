-- Rollback of 20261219187000_size_zero_is_invalid: a size below 1 byte is refused as too large again.
BEGIN;
SET LOCAL lock_timeout = '5s';
SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('gugu:foundation-install:v1', 0));
DO $order$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM gugu_install.releases WHERE version = '20261219187000_size_zero_is_invalid')
       OR EXISTS (SELECT 1 FROM gugu_install.releases WHERE version <> 'foundation-v1' AND version > '20261219187000_size_zero_is_invalid') THEN
        RAISE EXCEPTION '20261219187000_size_zero_is_invalid rollback requires its release and no later release';
    END IF;
END $order$;

DO $sizes$
DECLARE r record; definition text;
BEGIN
    FOR r IN SELECT * FROM (VALUES
        ('chat.file_managed_upload_prepare(text,text,bigint,text)',
         $new$IF p_bytes IS NULL OR p_bytes<1 THEN
        RAISE EXCEPTION 'An upload declares its size, at least 1 byte' USING HINT='file_transfer_invalid';
    END IF;
    IF p_bytes>chat.file_transfer_parameter(cfg,'file_max_bytes') THEN$new$,
         $old$IF p_bytes IS NULL OR p_bytes<=0 OR p_bytes>chat.file_transfer_parameter(cfg,'file_max_bytes') THEN$old$),
        ('chat.attachment_declare(text,text,bigint,text,integer,integer,text)',
         $new$IF p_size_bytes IS NULL OR p_size_bytes<1 THEN
        RAISE EXCEPTION 'A declaration names its size, at least 1 byte' USING HINT='file_transfer_invalid';
    END IF;
    IF p_size_bytes>up.max_bytes THEN$new$,
         $old$IF p_size_bytes IS NULL OR p_size_bytes<1 OR p_size_bytes>up.max_bytes THEN$old$),
        ('chat.file_blob_register(text,text,text,bigint,text,integer,integer)',
         $new$RAISE EXCEPTION USING HINT = 'file_transfer_invalid', MESSAGE = format('file_blob_register: size must be at least 1 byte, got %s', p_size_bytes)$new$,
         $old$RAISE EXCEPTION USING HINT = 'file_too_large', MESSAGE = format('file_blob_register: size must be at least 1 byte, got %s', p_size_bytes)$old$)
    ) AS patches(signature,before_text,after_text)
    LOOP
        SELECT pg_get_functiondef(r.signature::regprocedure) INTO definition;
        IF (length(definition)-length(replace(definition,r.before_text,'')))/length(r.before_text)<>1 THEN
            RAISE EXCEPTION 'Unexpected release state: %',r.signature;
        END IF;
        EXECUTE replace(definition,r.before_text,r.after_text);
    END LOOP;
END $sizes$;

GRANT EXECUTE ON FUNCTION chat.file_managed_upload_prepare(text,text,bigint,text),
    chat.attachment_declare(text,text,bigint,text,integer,integer,text) TO authenticated;
GRANT EXECUTE ON FUNCTION chat.file_blob_register(text,text,text,bigint,text,integer,integer) TO service_role;
DELETE FROM gugu_install.releases WHERE version = '20261219187000_size_zero_is_invalid';
NOTIFY pgrst, 'reload schema';
COMMIT;
