-- A group or topic with no number of its own now turns its agents passive above 3 of them, not 5.
-- A line that already has 4 or 5 agents and has not tripped does so when the next member joins it.
-- Rollback: ops/rollback-agent-flood-default-three.sql
SET LOCAL lock_timeout = '5s';

CREATE OR REPLACE FUNCTION chat.agent_flood_threshold_for(p_chat_id text) RETURNS integer
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'chat', 'public', 'pg_catalog'
    AS $$
    SELECT COALESCE(
        c.agent_flood_threshold,
        (SELECT src.agent_flood_threshold FROM chat.chats src WHERE src.id = c.source_chat_id),
        3  -- 产品默认。
    )
    FROM chat.chats c
    WHERE c.id = p_chat_id
      -- 与第九轮同一条纪律:DEFINER 的探针 ❌ 不许「传谁的 id 都行」。
      -- 服务端(触发器,auth.uid() 为空)放行;登录用户必须自己看得见这条线。
      AND ((SELECT auth.uid()) IS NULL OR chat.is_member(c.id) OR chat.can_see_topic(c.id));
$$;
-- Replacing a function takes authenticated's right to call it away (gg_revoke_public_execute_on_functions).
GRANT EXECUTE ON FUNCTION chat.agent_flood_threshold_for(p_chat_id text) TO authenticated;

COMMENT ON FUNCTION chat.agent_flood_threshold_for(p_chat_id text) IS '这条线实际生效的 agent 数量线。继承链只在这里实现一次:自己填的 → 来源那条线填的 → 3。';
COMMENT ON COLUMN chat.chats.agent_flood_tuned_at IS '这个群因为 agent 超过数量线被自动全员转 passive 的时刻。一次性闸门:撤回也不清空,同一个群不会因为同一条线被改第二次(spec:只做一次,否则就是跟用户打架)。';
COMMENT ON COLUMN chat.chats.agent_flood_threshold IS '这条线上「agent 超过几个就全员转 passive」。NULL = 继承(话题跟来源那条线,群跟产品默认,见 chat.agent_flood_threshold_for),❌ NULL 不是关闭 —— 关闭这条规则产品里没有这个开关,owner 要的是能改数,不是能关。';
