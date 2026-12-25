# Releases and commit-time triggers

Several tables carry `DEFERRABLE INITIALLY DEFERRED` constraint triggers that run at commit: the message event numbers
(e.g. `messages_ev_changed` on `chat.messages`) and the chat event flushes
(e.g. `chat_members_member_state_flush`). A row write that matches one queues an event on
that table until commit. While it is queued, PostgreSQL refuses `ALTER TABLE` on the table (including `ENABLE TRIGGER`,
`ADD CONSTRAINT` and `VALIDATE CONSTRAINT`) with `cannot ALTER TABLE "<table>" because it has pending trigger events`.

A release runs as one transaction, so a backfill followed by DDL on the same table hits this whenever the backfill changes
a row the trigger watches. A fresh-install fixture whose rows the backfill does not change will not show it: give the
fixture rows the backfill really changes.

How to write such a release:

- Do the DDL before the write when the order allows it.
- When the write must come first (a backfill between `DISABLE TRIGGER` and `ENABLE TRIGGER`, or before a constraint), turn the
  commit-time trigger off for that one statement as well and queue its work somewhere the release does not alter. For a
  message change that is `chat.mark_message_changed(id, chat_id)`: it queues the same commit-time numbering on
  `chat.message_marks` (`message_marks_number`), so a release that
  changes or marks messages must not alter `chat.message_marks`: every change to a message, its reactions,
  deliveries or delivery blocks is written there.
- Do not use `SET CONSTRAINTS ALL IMMEDIATE` between the write and the DDL. It runs every queued commit-time trigger in the middle of the
  release, so event numbers are allocated, and their per-chat head rows locked, long before commit, against the design
  that numbers are taken last.
