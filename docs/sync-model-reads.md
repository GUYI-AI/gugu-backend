# Sync model reads and events

The client keeps one local table of cells (a conversation, my seat in it, its list row, a roster, an identity, an
alias). These reads fill many cells at once, and these events say which cells changed. Released reads
(`list_rows`, `list_attention`, `sync_snapshot`, `list_member_ids`, `list_conversation_memberships`) are unchanged.

## `chat.my_list(p_chat_ids text[] DEFAULT NULL) → json`

Every conversation of my list in one answer, or the given ones (at most 200; one not in my list is absent: that is the
"not in my list" answer for that id).

```
{ rows: [row], people: [identity], complete: true, personal_state_observed_revision: "<n>" }
```

- Which rows: `chat_private.my_list_seats`, the rule `list_rows` uses. Newest first by
  `COALESCE(last_message_at, created_at)`, then id.
- A row includes the seat version `list_v` (a decimal bigint string), the conversation (`id, kind, status, public_id, name, avatar_url, created_at, source_chat_id,
  next_message_seq, pinned_message_id`), `peer_user_id` for a direct conversation, my seat (`role,
  notification_level, is_pinned, last_read_seq, version, settings_version, native_personal_activity_at,
  native_personal_activity_revision`),
  the line (`preview` without `chat_id`, `latest_seq`, `head_seq`, `settings_v` for a group, `first_unread`, `calls`,
  `first_call`, `latest_call` without `chat_id`, or `latest_call_is_preview: true` when the newest call is the preview
  message), `peer_alias` / `alias`. Null fields are not sent (absent = null), except `sender_user_id` in `preview` and
  `latest_call`, which is always present (null: a system notice). Every row is published and not deleted for me.
- A direct conversation's peer is the other seat I can see (a visible seat, or my own agent's), as
  `list_conversation_memberships` decides; a direct conversation whose peer I cannot see has no row.
- `role` is my seat's own role; `list_rosters` gives the management role (see below).
- `people`: each direct conversation's peer once: `id, display_name, avatar, type, owner_user_id, created_at,
  removed_at, gugu_number`.
- `complete`: one answer with no cap, so a successful call is whole. Only a whole answer may remove keys on the client.
- Callers: signed in, live, with a valid session (`hooks.principal_session_valid`). Any other caller gets an error (42501), not an
  empty list: an empty whole answer would say every conversation is gone.
- Where both reads return the same conversation, `my_list` agrees with `list_rows` on the shared fields. Both use the same rule
  functions (`my_list_previews`, `my_list_details`), whose rule helpers are inlinable SQL so neither read pays a
  function call per row.

## `chat.list_rosters(p_chat_ids text[] DEFAULT NULL) → jsonb`

Many rooms' lean rosters in one answer: without ids every group of my list; with ids (at most 200) those rooms where
`list_member_ids` would answer me.

```
{ rooms: [{ chat_id, complete: true, roster_v, seats: [[user_id, role, type, listen_mode, joined_at]] }], people: [identity], complete: true }
```

Seats and roles are the rows `list_member_ids` returns (`chat.active_members`, `chat.management_authority`): the role
management checks use. For a group it equals the seat's role; for a topic it is the member's role in the source group. `people`
holds every seated person and every seated agent's owner once. `roster_v` is the number roster events carry.
The fifth element, `joined_at` (since `20261213080000`), is what seats are ordered by, then `user_id`.

## `chat.open_chat` → also `people`

The identities (same 8 fields) of everyone the rows in `changed` and `latest` draw, once each: senders, the authors of
the messages they reply to, and the people they address (not `*`).

## Completeness of table reads

Table and view reads through PostgREST say whether they are whole when asked with `Prefer: count=exact`
(`Content-Range: first-last/total`, 206 when cut by `db-max-rows`, 1000 in our deployments). A key-list reader pages
on a unique key until it holds `total` rows and only then treats the answer as whole.

## Events

- Seat stamps: `version` is moved only by the read writes, as before. `settings_version` is moved by every change of
  `is_pinned` or `notification_level`; a pin or mute write reads it back (PostgREST `return=representation`,
  `select=settings_version`), and the `self` pin / mute event carries it beside `version`. Only the server writes it.
- `user:<me>` `list` kinds: `joined`, `left` (I left), `removed` (I was removed), `archived` (the conversation was
  archived), `closed` (a direct conversation closed for me because its peer agent was removed; my seat stays),
  `offline` (an archived agent's direct conversation leaves my list; my seat stays). Taking `closed` / `offline` back
  is `joined`.
- `chat:<conversation>` `room` {kind: 'roster', v, seats?} and, for a group, `chat:<group>:head` `roster`
  {chat_id, v, seats?}: the roster changed; `v` is its roster version (the head event takes no `head_seq`). See
  "Roster seats" below.
- Account log `agent_changed` {agent_user_id, removed_at}: an identity was removed; sent to the person, their friends,
  the people in conversations with them and an agent's owner. The global `gugu:identity:lifecycle` broadcast remains
  until released clients read removals from the log.
- Account log `friendship_changed` / `chat_meta_changed` with {change: 'alias', alias}: an alias edit and its new value
  (null when removed).

## Roster seats

- `seats` is the complete change the event makes to the conversation's active seats, ordered by `user_id`. It is
  read when the events are flushed: usually at commit, after every statement of the transaction (see "Commit and
  flush" below for the exception):
  `{user_id, type, left: false, role, listen_mode, last_read_seq, joined_seq, joined_at?, person?}` for a seat in the roster
  after the event, `{user_id, type, left: true}` for one no longer in it. `role` follows `list_rosters` (in a topic,
  the member's role in its source group). `joined_at` (where `list_rosters` orders the seat: `joined_at`, then
  `user_id`) and `person` (`list_rosters`' identity cell without `id` and `type`, nulls left out) are on seats that
  came in: new members, members who left and joined again in the same transaction (a new seat, new `joined_at` and
  `joined_seq`), and restored archived agents, which keep their original `joined_at`. A role or listen mode change has no
  `person`. A seat that joined and left in the same transaction is in neither list; `seats: []` means no seat changed.
  A `left` entry can name a seat the reader never had.
- No `seats`: more than 32 distinct seats were touched since the last flush, or the payload `{chat_id, kind, v, seats}` would exceed 16,384 bytes.
  Read the roster.
- `joined_seq`: the conversation's last message seq at the seat's join point (`chat_members.joined_ingest_seq`, the
  delivery gate). Messages with `seq <= joined_seq` came before the seat joined. Leaving and joining again is a new
  join point. A restored archived agent keeps its original one. A seat pulled into a topic by a message joins just
  before that message. Null for seats from before the release.
- Versions: each roster event takes the next `v` (+1), only when its transaction commits, under the conversation's
  heads-row lock held until commit, so `v` follows commit order and Realtime delivers a channel's events in that
  order. A `v` other than the reader's own + 1 means a missed event. One transaction is one event. A transaction that
  flushes early (`archive_group_as`, `archive_topic_as`, `remove_group_member_as`) and then changes the roster
  again sends a second event, `v + 1`.
- A `read` event is sent when its statement runs, but a roster event is sent when the events are flushed (usually
  at commit). If a seat joins and marks messages read in one transaction, its `read` event arrives first. The roster
  event carries the same position.
- Sources: membership rows inserted, deleted, or changed in role or listen mode; an agent archived or restored; an
  identity removed (its group and topic seats). A role change in a group is also an event in each of the group's
  topics where that member has a live seat (a topic seat shows the source-group role): one event and one `v` per such
  topic, nothing in topics where the member has no seat. A group listen mode change does not reach topics.
- Commit and flush: the seats are read when the events are flushed. That is at commit, unless the transaction
  flushed early (above). The 32-seat cap counts the distinct seats touched within one flush interval: not the net
  change, and not the whole transaction (a flush starts a new count). Adding 33 people and removing them before one
  flush sends no `seats`, and the reader reads once although nothing changed.
  If a transaction flushes early and then marks read, the roster event carries the read position at the flush and
  the `read` event, later in the same commit, carries the new one.
- `open_chat`'s `reads[]` carries `joined_seq`. `events_since` answers `room` ({kind: {v}}, as `open_chat`), so a
  reader that reconnects can compare versions.

## Row values and read hints

Each personal `list`, `row` or `self` event for a numbered seat carries its `list_v`. A whole row has the same
number as its event, even when several changes to a seat share a flush. Compare decimal strings as integers.
The shared group or topic line has a `head_seq` and contains no personal seat settings.

- A personal `row` or `list joined` can carry the viewer's whole row and any direct peer in `people`. Each
  `flush_chat_events` call computes up to ten such values. An oversized result still uses one slot. Further
  candidates in that flush carry `read: true` with their identifiers and `list_v`. A later flush in the same
  transaction has a fresh budget.
- A value fits when the combined JSONB payload, rendered as text, is at most 16,384 bytes. An oversized
  personal value leaves out `row` and `people`. An oversized shared value leaves out `line` and keeps
  `chat_id`, any `topic_id` and `head_seq`. Both give `read: true` to request confirmation if still needed.
  A hint never means that a conversation has left the list. A shared deletion or recall can carry only its
  sequence and identifiers without a line.

## Rolling back

Stop clients that require the new reads. Run the rollback scripts in descending release order. Each takes
the installation lock and checks the release ledger before changing the schema. Allow time to lock and scan
the seat version table and, when removing settings versions, the membership table.

Each script owns its transaction. Run the original script on its own. Inside an existing transaction,
use the repository wrapper in `tests/support/opsRollback.ts`, which removes the outer `BEGIN` and `COMMIT`
and uses a savepoint. Running the original script inside a transaction commits the caller's pending
changes too. A later outer `ROLLBACK` cannot undo them.

Clients can retain a departure or an acknowledged setting across a reinstall. The installer keeps one
number in `gugu_install.list_version_floor`, even after rollback. It starts at zero. Each counter rollback
moves it above both the previous floor and the highest stored version of that counter. It contains no
user or conversation identifiers. On reinstall, unwritten seats read the floor and the first change
advances from it. No membership data needs to be replayed.

An archive or removal receipt returns the affected seat's last number, even after departure. A current
seat with no recorded number gets the installation floor, including on repeat archive. An actor without
a seat or a recorded number gets zero.

A test database with an earlier draft of these releases will fail the installer digest check. Rebuild
the disposable fixture from the current source. Never edit an installed release ledger to bypass the check.
