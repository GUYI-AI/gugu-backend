-- Roll back 20261220150000_read_rule_one_door: put every patched body back as it was, then drop chat_private.require_readable.
BEGIN;
SET LOCAL lock_timeout = '5s';
SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('gugu:foundation-install:v1', 0));
DO $order$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM gugu_install.releases WHERE version = '20261220150000_read_rule_one_door')
       OR EXISTS (SELECT 1 FROM gugu_install.releases WHERE version <> 'foundation-v1' AND version > '20261220150000_read_rule_one_door') THEN
        RAISE EXCEPTION '20261220150000_read_rule_one_door rollback requires its release and no later release';
    END IF;
END $order$;
DO $patch$
DECLARE change record; definition text; original_acl aclitem[]; permission record;
BEGIN
    FOR change IN SELECT * FROM (VALUES
        ('chat.topic_source_state(text,text)'::regprocedure,
         $old$    -- 读不到这条话题(chat.history_floor)就什么都不回,与 chat_facts 同一个判断。
$old$,
         $new$    -- 看不见这条话题就什么都不回(与 chat_facts 同形:话题成员,或来源线成员)。
$new$),
        ('chat.topic_source_state(text,text)'::regprocedure,
         $old$    IF chat.history_floor(p_topic_chat_id, v_actor) IS NULL THEN
        RETURN;
    END IF;
$old$,
         $new$    IF NOT (chat.is_chat_member(p_topic_chat_id, v_actor)
            OR chat.is_chat_member(p_topic_chat_id, v_caller)
            OR chat.is_chat_member(v_source_chat, v_actor)
            OR chat.is_chat_member(v_source_chat, v_caller)) THEN
        RETURN;
    END IF;
$new$),
        ('chat.chat_facts(text,text)'::regprocedure,
         $old$     WHERE c.id = v_chat_id;
$old$,
         $new$     WHERE c.id = v_chat_id
       AND (
           chat.is_chat_member(c.id, v_actor)
           -- 主人看得见的,替他办事的 agent 也读得到(这就是它替换掉的那条裸读的可见域)。
           OR chat.is_chat_member(c.id, v_caller)
           -- 可见继承来源:看得见来源线就看得见这条话题存在(spec)。
           OR (c.kind = 'topic' AND c.source_chat_id IS NOT NULL
               AND (chat.is_chat_member(c.source_chat_id, v_actor)
                    OR chat.is_chat_member(c.source_chat_id, v_caller)))
       );
$new$),
        ('chat.chat_facts(text,text)'::regprocedure,
         $old$    PERFORM chat_private.require_readable(COALESCE(v_chat_id, p_chat_id), v_actor);
    RETURN QUERY
    SELECT c.id, c.kind, c.source_chat_id, c.group_prompt, c.public_id, true
$old$,
         $new$    RETURN QUERY
    SELECT c.id, c.kind, c.source_chat_id, c.group_prompt, c.public_id, true
$new$),
        ('chat.list_member_ids(text,text)'::regprocedure,
         $old$    PERFORM chat_private.require_readable(p_chat_id, v_actor);
$old$,
         $new$    -- 与 chat.chat_facts 同一个可见域:actor 在,或调用者(主人)在,或这是一条话题而两人之一在来源线。
    IF NOT EXISTS (
        SELECT 1 FROM chat.chats c
         WHERE c.id = p_chat_id
           AND (
               chat.is_chat_member(c.id, v_actor)
               OR chat.is_chat_member(c.id, v_caller)
               OR (c.kind = 'topic' AND c.source_chat_id IS NOT NULL
                   AND (chat.is_chat_member(c.source_chat_id, v_actor)
                        OR chat.is_chat_member(c.source_chat_id, v_caller)))
           )
    ) THEN
        RETURN;
    END IF;
$new$),
        ('chat.list_topics_of_chat(text,text,text)'::regprocedure,
         $old$    PERFORM chat_private.require_readable(p_source_chat_id, v_actor);
$old$,
         $new$    -- 与 create_topic 同形:actor 在来源线,**或** actor 是 agent 且主人在来源线。
    -- 两边不同形的后果是 agent 开得出话题却列不出来,而这个函数的用途正是
    -- 「开第二条之前先看看有没有」—— 它永远回「没有」,于是同一个问题被开成一串重复的线。
    IF NOT chat.is_chat_member(p_source_chat_id, v_actor)
       AND NOT (COALESCE(v_actor_is_agent, false)
                AND v_actor_owner IS NOT NULL
                AND chat.is_chat_member(p_source_chat_id, v_actor_owner)) THEN
        RETURN;
    END IF;
$new$),
        ('chat.messages_by_id_as(text,text,text)'::regprocedure,
         $old$    IF p_chat_id IS NOT NULL THEN PERFORM chat_private.require_readable(p_chat_id, p_as); END IF;
    IF p_id ~ '^#[0-9]{1,15}$' THEN
$old$,
         $new$    IF p_id ~ '^#[0-9]{1,15}$' THEN
$new$),
        ('chat.message_search_as(text,text,text,bigint,integer,text[],boolean,boolean,text[])'::regprocedure,
         $old$    IF p_chat_id IS NOT NULL THEN PERFORM chat_private.require_readable(p_chat_id, v_actor); END IF;
    IF p_chat_id IS NULL AND p_before_seq IS NOT NULL THEN
$old$,
         $new$    IF p_chat_id IS NULL AND p_before_seq IS NOT NULL THEN
$new$),
        ('chat.message_history_as(text,text,text,bigint,integer,bigint,bigint)'::regprocedure,
         $old$    PERFORM chat_private.require_readable(p_chat_id, v_actor);
    IF num_nonnulls(p_before_seq, p_around_seq, p_after_seq) > 1 THEN
$old$,
         $new$    IF num_nonnulls(p_before_seq, p_around_seq, p_after_seq) > 1 THEN
$new$)
    ) AS edits(fn, before_text, after_text) LOOP
        definition := pg_catalog.pg_get_functiondef(change.fn);
        IF pg_catalog.array_length(pg_catalog.string_to_array(definition, change.before_text), 1) <> 2 THEN
            RAISE EXCEPTION 'rollback read_rule_one_door: unexpected definition of %', change.fn;
        END IF;
        SELECT COALESCE(p.proacl, pg_catalog.acldefault('f', p.proowner)) INTO original_acl FROM pg_catalog.pg_proc p WHERE p.oid = change.fn;
        EXECUTE pg_catalog.replace(definition, change.before_text, change.after_text);
        -- The foundation's DDL trigger closes CREATE OR REPLACE functions too: restore exactly the predecessor's grants.
        FOR permission IN SELECT a.grantee, bool_or(a.is_grantable) AS grantable
          FROM pg_catalog.aclexplode(original_acl) a WHERE a.privilege_type = 'EXECUTE' GROUP BY a.grantee LOOP
            EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION %s TO %s%s', change.fn,
              CASE WHEN permission.grantee = 0 THEN 'PUBLIC' ELSE pg_catalog.quote_ident(pg_catalog.pg_get_userbyid(permission.grantee)) END,
              CASE WHEN permission.grantable THEN ' WITH GRANT OPTION' ELSE '' END);
        END LOOP;
    END LOOP;
END $patch$;
DROP FUNCTION chat_private.require_readable(text, text);
DELETE FROM gugu_install.releases WHERE version = '20261220150000_read_rule_one_door';
COMMIT;
