-- gugu:transaction off
CREATE INDEX CONCURRENTLY IF NOT EXISTS messages_sender_chat_idx ON chat.messages (sender_user_id, chat_id);
