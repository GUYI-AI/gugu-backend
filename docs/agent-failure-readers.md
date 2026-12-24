# Agent failure messages: reader and routing audit

The approved v6 presentation belongs to the client.
This release only keeps host-authored failure messages out of Agent context and
prevents those messages from waking Agents, including when they quote a source.
Public group/topic failure references are context only: they do not implicitly
call the source author. A host may explicitly address the human author on the
first failure of an incident, using the existing recipient field.
It identifies failures by `client_message_id LIKE 'turn-failure:%'`, never by
prose, language, content type or a list of reason codes.

## Reader inventory

The inventory follows the client's MCP message tools and host inbox/bootstrap
paths, then checks their database dependencies. Human actors retain the existing
results, membership/history floors, whisper rules and authorization.

| Entry | Agent use and treatment |
| --- | --- |
| `chat.message_history_as` | Main timeline, threads and history pagination. Exclude marked rows before the limit, only for Agent actors. |
| `chat.message_search_as` | Scoped and cross-chat MCP searches. Same actor filter before ordering/limit; retain the text-search index. |
| `chat.messages_by_id_as` | MCP references, UUID prefixes and `#seq`, reply-source lookups and file-source resolution. Filter both lookup branches for Agent actors. |
| `chat.list_my_chats_as` | MCP conversation list. For an Agent, compute its latest visible, non-whisper, unmarked preview; human actors still receive the stored preview. |
| `chat.message_reply_preview_row` | Push/device-command reply preview; `message_reply_preview_for` delegates here. No preview of a marked row for an Agent viewer. Human previews remain visible. |
| `chat.can_read_message` | Inbox reply preview and single-message authorization checks. A marked row is unreadable only to an Agent actor. |
| `identity.pull_agent_inbox_v2` | Authoritative unread pull, reconnect, pagination and rescan. Filter marked rows even if an old wake record already exists. Its reply join also uses the filtered `can_read_message`. |
| `identity.agents_with_inbox` | Host startup/reconnect roster scan. A legacy failure wake does not make an Agent appear to have actionable unread. |
| `identity.get_thread_messages` | Host-only initial thread context (`threadMessagesRest.ts` → inbox host). It already excludes system messages; additionally reject the marker independently of content type. Human message-list reads do not use this RPC. |
| `identity.get_agent_join_context` | First-join background-count/history hint. Exclude failure rows from the count and its cursor. It returns no message prose. |
| `chat.topic_source_state` | Topic-source excerpt. An Agent sees the existing `unreadable` result for a failure source, not its prose; a human still sees the source. |
| `chat.list_topics_of_chat` | Topic metadata/counts. Count the Agent-visible history consistently, excluding failure rows only for Agent actors. Source IDs remain references, not excerpts; dereferencing uses the filtered readers above. |
| `chat.activity_metadata_as` | MCP activity/time metadata. Omit failure events for Agent actors; ordinary events and human results remain. |

Other paths checked:

- `chat.chat_facts` returns identity, kind, source-chat identity and group rules,
  not messages or excerpts. `list_owner_groups_as` returns group metadata only.
- `chat.message_reply_routing_target` determines whom an ordinary message
  addresses, not its context. The marked failure's own wake is stopped separately.
- `chat.widget_origin` only resolves widget messages. File/attachment RPCs read
  attachment references, not the host's system failure rows. They are not general
  message-history alternatives.
- `chat.message_row`, `sync_since`, `open_chat`, `events_since`,
  `list_chat_previews`, attention/unread locators and conversation channels are
  signed-in human UI paths, not MCP actor readers. Their message visibility is
  unchanged. The separately approved group failure call rule is described below.
- The MCP owner-friend DM exception uses the human actor on the owner's explicit
  request. Those conversations contain two humans, with no Agent seat authorized
  to write a host failure. No new owner-read or visibility exception is added.
- An `agent.deliver` command triggers the authoritative inbox pull; its payload
  is not an alternate history feed. Both insertion-time routing callers now pass
  the marker to `message_wakes_agent`, so a new failure creates neither a wake nor
  a delivery command. Existing queued wake records are excluded at pull/boot scan.

## Routing, migration and rollback

`message_wakes_agent` now takes the marker as its final required argument. Both
callers (`record_message_agent_wakes`, `enqueue_agent_deliver_device_command`)
pass `NEW.client_message_id`. A marked message always returns false, even with an
Agent reply target, explicit recipients, `@all` or a passive recipient. Normal
addressed traffic keeps its existing routing. The old overload is removed.

`chat.message_call_rows` suppresses only the implicit reply branch for public
group/topic rows carrying the failure marker. Explicit recipients still produce
the usual `named` call and mobile push candidate. Normal replies, direct chats,
whispers, explicit names and everyone calls retain their existing behavior.
No push-worker changes, backfill, notification fields, tables or switches are
introduced. Old clients write no recipients or source reference for failure
rows; those rows remain human-visible and silent with this backend installed.
The client host is responsible for supplying the original human author only
when the source explicitly addressed this Agent and the persisted incident has
not already notified them. Later updates, merged rows and recovery supply no
recipients; a host restart must reuse that persisted incident decision.
