-- Drop five tables that no released client, no other repository and nothing in the database reads or writes:
-- what is left of one-time moves and of a feature that was taken out. Their rows go with them and
-- ops/rollback-drop-retired-tables.sql brings the tables back empty, so a server that wants those rows exports them
-- before upgrading.
--
-- Dropping a table with a foreign key also locks the table it points to, and four of those are busy. Take every lock
-- in one statement before the first change and give up early: each wait stays short, so that four of them in a row do
-- not reach another session's deadlock check (1 s). A refused install changes nothing, and running the installer
-- again goes on from here.
SET LOCAL lock_timeout = '250ms';
LOCK TABLE identity.users, identity.gugu_devices, chat.chats, chat.workspace_items,
    chat.catch_up_summaries, chat.file_device_revisions_retired, chat.legacy_attachment_adoptions,
    chat.workspace_name_migrations, identity.connection_legacy_functions IN ACCESS EXCLUSIVE MODE;

DROP TABLE chat.catch_up_summaries;
DROP TABLE chat.file_device_revisions_retired;
DROP TABLE chat.legacy_attachment_adoptions;
DROP TABLE chat.workspace_name_migrations;
DROP TABLE identity.connection_legacy_functions;
