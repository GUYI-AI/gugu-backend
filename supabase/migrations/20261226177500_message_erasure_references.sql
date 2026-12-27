-- gugu:transaction off
-- Account erasure locks matching messages in id order, then rewrites each set separately.
-- One GIN index covers both sides of the OR (array overlap and jsonb key existence) and both updates.
CREATE INDEX CONCURRENTLY IF NOT EXISTS messages_erasure_refs_idx ON chat.messages USING gin (to_user_ids, deleted_for_user_ids);
