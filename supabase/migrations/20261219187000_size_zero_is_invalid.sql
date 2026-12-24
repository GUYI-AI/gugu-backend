-- A declared size below 1 byte is not a file that is too large: it is an invalid request (file_transfer_invalid, 400).
-- Three refusals said too large for it (413): the upload's prepare, the message's declaration and the blob's
-- registration. Each now refuses a missing or non-positive size as invalid, and keeps too_large for sizes over the limit.
SET LOCAL lock_timeout = '5s';

DO $sizes$
DECLARE r record; definition text;
BEGIN
    FOR r IN SELECT * FROM (VALUES
        ('chat.file_managed_upload_prepare(text,text,bigint,text)',
         $old$IF p_bytes IS NULL OR p_bytes<=0 OR p_bytes>chat.file_transfer_parameter(cfg,'file_max_bytes') THEN$old$,
         $new$IF p_bytes IS NULL OR p_bytes<1 THEN
        RAISE EXCEPTION 'An upload declares its size, at least 1 byte' USING HINT='file_transfer_invalid';
    END IF;
    IF p_bytes>chat.file_transfer_parameter(cfg,'file_max_bytes') THEN$new$),
        ('chat.attachment_declare(text,text,bigint,text,integer,integer,text)',
         $old$IF p_size_bytes IS NULL OR p_size_bytes<1 OR p_size_bytes>up.max_bytes THEN$old$,
         $new$IF p_size_bytes IS NULL OR p_size_bytes<1 THEN
        RAISE EXCEPTION 'A declaration names its size, at least 1 byte' USING HINT='file_transfer_invalid';
    END IF;
    IF p_size_bytes>up.max_bytes THEN$new$),
        ('chat.file_blob_register(text,text,text,bigint,text,integer,integer)',
         $old$RAISE EXCEPTION USING HINT = 'file_too_large', MESSAGE = format('file_blob_register: size must be at least 1 byte, got %s', p_size_bytes)$old$,
         $new$RAISE EXCEPTION USING HINT = 'file_transfer_invalid', MESSAGE = format('file_blob_register: size must be at least 1 byte, got %s', p_size_bytes)$new$)
    ) AS patches(signature,before_text,after_text)
    LOOP
        SELECT pg_get_functiondef(r.signature::regprocedure) INTO definition;
        IF (length(definition)-length(replace(definition,r.before_text,'')))/length(r.before_text)<>1 THEN
            RAISE EXCEPTION 'Unexpected predecessor: %',r.signature;
        END IF;
        EXECUTE replace(definition,r.before_text,r.after_text);
    END LOOP;
END $sizes$;

-- The installation DDL guard closes replaced functions too; restore only their existing API grants.
GRANT EXECUTE ON FUNCTION chat.file_managed_upload_prepare(text,text,bigint,text),
    chat.attachment_declare(text,text,bigint,text,integer,integer,text) TO authenticated;
GRANT EXECUTE ON FUNCTION chat.file_blob_register(text,text,text,bigint,text,integer,integer) TO service_role;

NOTIFY pgrst,'reload schema';
