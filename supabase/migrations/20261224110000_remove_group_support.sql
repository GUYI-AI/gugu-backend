-- Removes the earlier group-based support: an official help group (support_help) and an agent that answered in it
-- through two database logins of its own (support_agent). No client or service calls it, and its boundary triggers ran
-- on every message, device command, membership and account change. Its rows are not recoverable.
-- Rollback: ops/rollback-remove-group-support.sql (ledger only).
SET LOCAL lock_timeout = '5s';

DROP TRIGGER support_agent_sender_boundary ON chat.messages;
DROP TRIGGER support_grants_group_changed ON chat.chats;
DROP TRIGGER support_grants_membership_changed ON chat.chat_members;
DROP TRIGGER support_agent_delivery_boundary ON identity.gugu_device_commands;
DROP TRIGGER support_grants_identity_changed ON identity.users;
DROP TRIGGER support_grants_auth_changed ON auth.users;

DROP FUNCTION identity.official_help_info(), identity.official_help_join(bigint, text),
    identity.publish_support_help_configuration(bigint, text, text, text[], text, text),
    identity.set_support_help_release_gate(text, boolean, text, text, text);

DROP TABLE support_agent.replies, support_agent.grants, support_agent.agents, support_agent.controllers,
    support_agent.audit, support_help.configuration_admins, support_help.configuration, support_help.audit,
    support_help.rate_limits, support_help.release_gate;

DROP FUNCTION support_agent.active_identity(text, text), support_agent.block_owner_delivery(),
    support_agent.block_owner_send(), support_agent.manage(text, text, jsonb), support_agent.request(text, text, jsonb),
    support_agent.revoke_changed_authority(), support_agent.same_hash(bytea, bytea),
    support_help.agent_isolation_verified(text, uuid, bigint), support_help.allow_call(text),
    support_help.configuration_version_changed(uuid, bigint, bigint), support_help.live_human(text),
    support_help.valid_configuration(uuid, bigint);

DROP SCHEMA support_agent, support_help;
DROP ROLE gugu_support_data, gugu_support_control;
