-- Drop chat.channel_connections: the built-in chat connectors are gone, WeChat is an app. Its rows (who was connected,
-- and their sealed tokens) go with it and ops/rollback-drop-channel-connections.sql brings the table back empty, so a
-- server that wants those rows exports them before upgrading. A layer that reads this table takes its readers out
-- before installing this.
--
-- Dropping a table with a foreign key also locks the table it points to. Take both locks in one statement before the
-- change and give up early; a refused install changes nothing, and running the installer again goes on from here.
SET LOCAL lock_timeout = '250ms';
LOCK TABLE identity.users, chat.channel_connections IN ACCESS EXCLUSIVE MODE;

DROP TABLE chat.channel_connections;
