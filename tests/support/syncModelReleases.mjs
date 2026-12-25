// The releases after the foundation, oldest first. rewindLaterReleases takes them back in reverse.
export const later = [
  '20261219130000_attachment_reply_inherits_recipients',
  '20261219140000_comment_default_recipients', '20261219180000_one_upload_place',
  '20261219182000_service_signed_download', '20261219182500_close_message_retraction',
  '20261219183000_one_folder_file_put', '20261219184000_too_large_names_its_limit',
  '20261219187000_size_zero_is_invalid', '20261219188000_topic_source_not_system',
  '20261219220000_device_host_state_columns', '20261220060000_cron_jobs_after_install_lock',
  '20261220070000_copy_and_document_through_place', '20261220090000_device_publish_one_place',
  '20261220120000_recipients_named_or_none', '20261220130000_file_content_one_writer',
  '20261220150000_read_rule_one_door', '20261220180000_cron_jobs_skip_during_install',
  '20261220190000_bots_as_agents', '20261220200000_attachment_message_keeps_bound_annotations',
  '20261220210000_bot_api_send_document', '20261220220000_bot_api_devdb_fixes',
  '20261220250000_files_api', '20261220320000_pull_agent_inbox_v2_one_overload',
  '20261220350000_connection_settle_unknown', '20261221164500_resolve_each_attachment_once',
  '20261221173000_open_chat_extend_tail', '20261222060000_device_upload_settle_imports_document',
  '20261222170000_whisper_owner_party',
  '20261224030000_whisper_reply_calls_recipient_only',
  '20261224040000_drop_replaced_rollback_tables',
  '20261224050000_file_transfer_import_lookup',
  '20261224110000_remove_group_support',
  '20261224120000_expert_presets_retired',
  '20261224230100_password_vault_conflict_status',
  '20261225030000_deleted_row_lookup_indexes',
  '20261225060000_probe_own_seats',
  '20261225070000_agent_sharing_removed',
  '20261225080000_resolve_reads_one_snapshot',
  '20261225081000_phone_sign_in_and_terms_consent_removed',
  '20261225083000_number_changes_together',
  '20261225093000_document_lease_key', // Two release names, not a key and its value. gitleaks:allow
  '20261225100000_attachment_gc_key', // As above. gitleaks:allow
  '20261225101000_expert_market',
  '20261225101500_expert_account_live',
  '20261225102000_provision_without_command_key',
  '20261225102100_erasure_while_others_send',
  '20261225104000_messages_sender_chat_index',
  '20261225104100_agent_rows_follow_conversations',
  '20261225110000_invite_policy',
  '20261225113000_bot_get_updates_waits',
  '20261225125000_search_reads_its_partitions',
  '20261225130000_identity_removal_ends_access',
  '20261225132000_friendship_exempt',
  '20261225134000_sandbox_rule_required',
  '20261225135000_invite_policy_present_members',
  '20261225135800_line_first_topic_and_delete']

export function rollbackFile(name) {
  return `rollback-${name.slice(15).replaceAll('_', '-')}.sql`
}
