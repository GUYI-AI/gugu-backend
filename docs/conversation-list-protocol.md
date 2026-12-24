# Personal conversation-list state

List presentation is a personal fact, separate from membership, history authorization and Agent lifecycle. The server keeps no hidden or cleared state for a conversation: hiding a row from a list is the client's own, per-device business, and every member reads the whole history of a conversation they sit in (directly, or through a topic's source). This protocol does not deploy a client or a backend.

Server-side hide, undo and clear (`hide_my_conversation`, `undo_my_conversation_hide`, `delete_my_conversation`) and the unused `delete_my_dm_conversation` are gone. Conversations hidden or cleared before that release came back, with their full history. `chat_members.conversation_deleted_at` remains: removing an Agent closes its DMs for the people on the other side (`identity.archive_user`).

## Publish a native personal message

Ordinary personal Agent messages can live in a native transcript without a `chat.messages` row. Their host calls:

```text
chat.publish_native_conversation_message(
  p_device_id text, p_agent_user_id text, p_session_id text,
  p_message_id text, p_chat_id text, p_occurred_at timestamptz
)
```

The owner, registered device, Agent and two-seat personal DM must match. Session/message identifiers are deduplication keys, never authorization credentials. This RPC does not copy message bodies or change notification/read rules.

At the first durable admission of a real personal input or reply, persist a publication UUID and an outbox item atomically with that message. Retain that UUID through streaming, finalization, provider aliases, local turn renumbering, process restart and network retries. Preserve the original message timestamp. Do not generate IDs by reading/replaying history, launching a task, or observing heartbeat/status changes. A job ID alone cannot identify several messages within a job.

The server deduplicates `(device_id, session_id, message_id)`. First publication returns `already: false` and records the personal activity time and revision; a matching retry returns `already: true` and changes nothing. Changing the Agent, chat or original timestamp under the same key is a conflict. The response includes the current decimal-string account revision.

Only new live personal inputs, replies directed to the owner, and explicit owner notifications enter this outbox. Group-delivery work, background tasks, historical imports/replay and repeated stream fragments do not create a new personal publication.

Ordinary publishers stage revisions until commit. Native publication needs a durable revision in its synchronous receipt: after admission and state writes, its terminal step flushes the staged recipient set in sorted user order, through the same internal implementation as the deferred trigger. The internal finalizer is closed to every API role. Native publication evidence survives device unregister/re-register, Agent removal and chat removal; only owner erasure purges it. Every request still rechecks current device ownership, Agent ownership and two-seat DM authorization; retained identifiers grant no access. The activity table has RLS and explicit `REVOKE ALL` for PUBLIC, anon, authenticated and service_role.

## Memberships projection

`list_conversation_memberships(p_chat_ids text[])` is a caller-scoped **display** projection. It can return an owned removed historical DM peer with `historical_only: true`; it does not make that identity an active member or grant message/file access. Other members' personal timestamps are not returned. Its `conversation_hidden_at` and `conversation_cleared_at` columns stay for released clients, which require them to be present, and are always null.

## Cross-member erasure lock order

`identity.erase_human_account` materializes its affected chat ID array once from the original live-membership predicate. Chat prelocks, physical member prelocks and the later management traversal all use that exact array: subsequent READ COMMITTED snapshots cannot expand it after heads have been published. It locks chats by chat ID, then their physical memberships by chat/user ID before its first mutation can publish any surviving peer revision. Its subsequent per-chat locks are reentrant. A concurrent invitation admitted after this snapshot is removed by the erased identity’s existing FK cascade; it does not add a late chat-row lock to the traversal. The installed erasure body and ACL are preserved, with a single guarded admission prelude; the real two-DM erasure regression uses a fixture trigger without rewriting the production function.
