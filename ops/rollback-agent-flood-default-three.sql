-- Rollback of 20261226177200_agent_flood_default_three.sql: the default is 5 again. Lines that tripped at the lower
-- default stay as they are; each has its own "undo all".
BEGIN;
SET LOCAL lock_timeout = '5s';
SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('gugu:foundation-install:v1', 0));
DO $order$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM gugu_install.releases WHERE version = '20261226177200_agent_flood_default_three')
       OR EXISTS (SELECT 1 FROM gugu_install.releases WHERE version <> 'foundation-v1' AND version > '20261226177200_agent_flood_default_three') THEN
        RAISE EXCEPTION '20261226177200_agent_flood_default_three rollback requires its release and no later release';
    END IF;
END $order$;

CREATE OR REPLACE FUNCTION chat.agent_flood_threshold_for(p_chat_id text) RETURNS integer
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'chat', 'public', 'pg_catalog'
    AS $$
    SELECT COALESCE(
        c.agent_flood_threshold,
        (SELECT src.agent_flood_threshold FROM chat.chats src WHERE src.id = c.source_chat_id),
        5  -- 产品默认。spec 原话就是这个数:「agent 超过 5 个会转为全员 passive」。
    )
    FROM chat.chats c
    WHERE c.id = p_chat_id
      -- 与第九轮同一条纪律:DEFINER 的探针 ❌ 不许「传谁的 id 都行」。
      -- 服务端(触发器,auth.uid() 为空)放行;登录用户必须自己看得见这条线。
      AND ((SELECT auth.uid()) IS NULL OR chat.is_member(c.id) OR chat.can_see_topic(c.id));
$$;
-- Replacing a function takes authenticated's right to call it away (gg_revoke_public_execute_on_functions).
GRANT EXECUTE ON FUNCTION chat.agent_flood_threshold_for(p_chat_id text) TO authenticated;

COMMENT ON COLUMN chat.chats.agent_flood_tuned_at IS '这个群因为 agent 超过 5 个被自动全员转 passive 的时刻。一次性闸门:撤回也不清空,同一个群不会因为同一条线被改第二次(spec:只做一次,否则就是跟用户打架)。';
COMMENT ON COLUMN chat.chats.agent_flood_threshold IS '这条线上「agent 超过几个就全员转 passive」。NULL = 继承(话题跟来源那条线,群跟产品默认 5),❌ NULL 不是关闭 —— 关闭这条规则产品里没有这个开关,owner 要的是能改数,不是能关。';
COMMENT ON FUNCTION chat.agent_flood_threshold_for(p_chat_id text) IS '这条线实际生效的 agent 数量线。继承链只在这里实现一次:自己填的 → 来源那条线填的 → 5。';

DELETE FROM gugu_install.releases WHERE version = '20261226177200_agent_flood_default_three';
COMMIT;
