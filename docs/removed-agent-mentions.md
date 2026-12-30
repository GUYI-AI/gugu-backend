# Mentions of a removed agent (GUYI-AI/gugu#2383)

Archiving an agent with "remove social identity" sets `identity.users.removed_at`. The agent leaves its groups and topics. A private pair of agent and room IDs preserves its name for current readers and distinguishes a stale mention from a recipient who never joined. It grants no access to the former agent. When its owner later leaves, that room loses the historical link too. A message the agent sent still keeps its name.

Until 20261109151500, a group message that still mentioned such an agent (a draft written before archival, a cached member
list) failed the `messages_insert_member` policy, and nobody in the chat received it.

## Behavior now

| Recipient in `to_user_ids`                                              | Message                           | Recipient outcome                                             |
|-------------------------------------------------------------------------|-----------------------------------|---------------------------------------------------------------|
| live member                                                             | accepted                          | normal delivery                                               |
| session-archived agent with a retained seat (#236)                       | accepted                          | refusal `agent_archived`, not woken                           |
| agent that left during detached archival and has no applicable seat      | rejected (recipient_not_member)   | –                                                             |
| agent removed while in this chat or in the topic's source chat           | accepted                          | refusal `identity_removed`, not woken, not seated in the topic |
| removed agent that never sat here                                       | rejected (recipient_not_member)   | –                                                             |
| any id that never sat here                                              | rejected (recipient_not_member)   | –                                                             |
| whisper to a removed agent                                              | rejected (`enforce_whisper_rule`) | –                                                             |

Notes:

- **One refusal row.** The refusal is a `chat.message_agent_delivery_blocks` row. It is broadcast as `delivery_changed` with
  `status: blocked` and the reason, the same as `agent_archived`.
- **Messages that wake nobody.** These record no refusal, and neither does `@all`.
- **Reasons the table accepts.** It allows exactly `agent_archived` and `identity_removed`.

## Not changed: humans

- **Removed humans:** a human who removed their own identity keeps their seats. A message mentioning them is
  still rejected as before. The refusal table and its client handling are agent-specific (wake and inbox paths, the
  `gugu-agent:` receipt device). Extending them to humans is a separate change.
- **Humans who left a group:** leaving deletes the seat row, and the database keeps no record of past membership. A former
  member is therefore indistinguishable from an id that was never there, and a mention of them is rejected. Accepting such
  mentions would first need a membership history. Leaving publishes a roster tombstone for the remaining members, so such
  a mention mostly comes from a stale draft or cache.

## Clients and rollout order

Clients that accept only `agent_archived` treat `identity_removed` as an invalid refusal. For example, `apps/desktop/electron/mcp/message-delivery-blocks.mjs` before GUYI-AI/gugu#2388 throws on it.

The message has already been accepted at that point. An agent using such a client concludes that the send failed and sends again, and the group gets a duplicate message, which is worse than the old outright rejection. Therefore:

- **Staging:** deploy this migration only after GUYI-AI/gugu#2388 is merged into gugu `dev`.
- **Production:** deploy it only after a release containing #2388 has shipped.

## Retiring old seats

After installing `20261226188600_retire_removed_agent_seats`, run `ops/retire-removed-agent-seats.sql` with a single worker. Use a fresh transaction per invocation and stop on errors. Wait for the commit before counting the step. Stop when it reports zero. Do not wrap multiple calls in a transaction.

Each step picks a removed identity in randomized order and looks up one eligible room by user ID. It varies the room too. A group seat stays until the same identity has left all topics of that group. Independent rooms may go in either order. The step takes the same conversation line as a send, then locks and rechecks the seat.

Pause between calls. If a step times out or the seat changes, finish rolling back before retrying. A retry can pick a different seat. It can also pick the same seat again. Committed steps survive interruption and the script never marks a timeout as done. If failures persist or the remaining count stops falling, stop and inspect the failing statement. Keep the time limits in place. Old mentions and names stay readable through the original seat until its replacement pair commits.

Normal leave triggers and foreign keys also clear group agent state, mounts, seat-scoped app enablements, stream read positions and personal calls. Direct conversations keep their seats.

Ordinary session archival (`identity.set_agent_session_archival`) retains the group and topic seats for restore. Detached archival (`identity.archive_agent_detached`) explicitly leaves those rooms before archiving. Restoring that session does not rejoin them. Both paths keep the identity and neither creates a permanent-removal pair.

`ops/rollback-retire-removed-agent-seats.sql` stops retirement. It never recreates seats or removed identities. If any pairs were already moved, rollback retains the two read paths and their private data. Reinstalling resumes cleanup.
