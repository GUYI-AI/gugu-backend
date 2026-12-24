-- Tables that held what earlier releases replaced, for their rollbacks: copies of function definitions and policies, and
-- rows moved or released once. Those rollbacks are gone and nothing reads these tables. A new installation never has them.
-- The rows are not recoverable. Rollback: ops/rollback-drop-replaced-rollback-tables.sql (ledger only).
SET LOCAL lock_timeout = '5s';

DROP TABLE IF EXISTS
    chat.project_groups_backup_20261203,
    chat_private.announcement_like_room_note_predecessor,
    chat_private.legacy_account_log_predecessor,
    chat_private.list_heads_predecessors,
    chat_private.message_row_wakes_predecessor,
    chat_private.open_chat_senders_predecessor,
    chat_private.open_chat_view_v_predecessor,
    chat_private.presence_events_carry_values_predecessor,
    chat_private.read_position_capped_at_head_predecessor,
    chat_private.request_group_join_line_first_predecessor,
    chat_private.roster_event_seats_predecessor,
    chat_private.roster_seat_reads_predecessor,
    chat_private.thread_read_no_wake_predecessor,
    chat_private.topic_reads_policy_predecessor,
    chat_private.topic_reads_predecessor,
    file_private.staging_cleanup_backup_20261119,
    file_private.staging_cleanup_control_backup_20261119,
    file_private.upload_release_backup_20261119;
