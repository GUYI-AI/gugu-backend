-- Reverses 20261225125000_search_reads_its_partitions. On a server with one partition the previous function finds the same messages.
BEGIN;
SET LOCAL lock_timeout = '5s';
SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('gugu:foundation-install:v1', 0));
DO $order$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM gugu_install.releases WHERE version = '20261225125000_search_reads_its_partitions')
       OR EXISTS (SELECT 1 FROM gugu_install.releases WHERE version <> 'foundation-v1' AND version > '20261225125000_search_reads_its_partitions') THEN
        RAISE EXCEPTION '20261225125000_search_reads_its_partitions rollback requires its release and no later release';
    END IF;
END $order$;

DO $patch$
DECLARE
    fn regprocedure := 'chat.message_search_as(text,text,text,bigint,integer,text[],boolean,boolean,text[])'::regprocedure;
    definition text := pg_catalog.pg_get_functiondef(fn);
    change record; original_acl aclitem[]; permission record;
BEGIN
    FOR change IN SELECT * FROM (VALUES
        ($old$        group_ids text[];
        scans text;
        -- All partitions share one modulus, which is their number.
        partitions integer := (SELECT count(*) FROM pg_catalog.pg_inherits WHERE inhparent = 'chat.message_search_docs'::regclass);
$old$,
         $new$        group_ids text[];
        scans text;
$new$),
        ($old$Each PGroonga partition need only$old$,
         $new$Each of the eight PGroonga partitions need only$new$),
        ($old$generate_series(0, partitions - 1) n$old$,
         $new$generate_series(0, 7) n$new$),
        ($old$'chat.message_search_docs'::regclass, partitions, n,$old$,
         $new$'chat.message_search_docs'::regclass, 8, n,$new$)
    ) AS edits(before_text, after_text) LOOP
        IF pg_catalog.array_length(pg_catalog.string_to_array(definition, change.before_text), 1) <> 2 THEN
            RAISE EXCEPTION 'search_reads_its_partitions: unexpected definition of %', fn;
        END IF;
        definition := pg_catalog.replace(definition, change.before_text, change.after_text);
    END LOOP;
    SELECT COALESCE(p.proacl, pg_catalog.acldefault('f', p.proowner)) INTO original_acl FROM pg_catalog.pg_proc p WHERE p.oid = fn;
    EXECUTE definition;
    -- The foundation's DDL trigger closes CREATE OR REPLACE functions too: restore exactly the predecessor's grants.
    FOR permission IN SELECT a.grantee, bool_or(a.is_grantable) AS grantable
      FROM pg_catalog.aclexplode(original_acl) a WHERE a.privilege_type = 'EXECUTE' GROUP BY a.grantee LOOP
        EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION %s TO %s%s', fn,
          CASE WHEN permission.grantee = 0 THEN 'PUBLIC' ELSE pg_catalog.quote_ident(pg_catalog.pg_get_userbyid(permission.grantee)) END,
          CASE WHEN permission.grantable THEN ' WITH GRANT OPTION' ELSE '' END);
    END LOOP;
END $patch$;

DELETE FROM gugu_install.releases WHERE version = '20261225125000_search_reads_its_partitions';
COMMIT;
