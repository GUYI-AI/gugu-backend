# Message search index

`chat.message_search_as` (the global search of the apps, a chat's own search, and the agents' `message_search` tool)
matched its words with `content ILIKE '%words%'`. No index answers that, so every search read the content of every
message in the actor's chats; once an actor's chats held about a tenth of the table, the planner read the whole table
instead. Its time grew with the messages stored, not with what was searched for.

Now `chat_private.message_read_text` gives a message's words and its comments, and `chat.message_search_docs`,
partitioned by group (eight partitions, or one on a new self-hosted server), keeps that text per message with its group (a topic's source chat, else its chat), chat, `created_at`
and `seq`. One trigger maintains it; each partition has a newest-first B-tree and a PGroonga index. The function walks
newest first before asking the index. Two flags in `p_kinds` are independent: `relevance` ranks words across chats and
`non_system` excludes notices before the limit.

A deployment whose PostgreSQL has no PGroonga cannot install the foundation; it fails there, before anything changes.

## What a search matches

The same rows as before: the words, case-insensitively, anywhere in the content, including inside a longer word and
for a single Chinese character. `%` and `_` are those characters. Full-width and half-width forms now also match each
other (NFKC). No words (the apps' search by sender or kind alone) is still every visible message, newest first.
Visibility is unchanged: `chat.message_visible_at` against each chat's history floor.

Why one index over both columns: a text index alone is asked once per chat by the planner (300 chats, 300 lookups),
and `pg_trgm` cannot use its index for words shorter than three characters, which is most Chinese searches.

### Keyed by an expression

The chat key of the index is `(chat_id || '')`, not the column. `chat_id` is `NOT NULL text`, so it is the same value,
and the search names that expression, so a search is still one lookup for "these chats, these words".

Keyed by the column, the index served every query on `chat.messages` with `chat_id = X` or `chat_id = ANY (...)`: its
operator class compares text with `=`, and PGroonga costs its lookup at zero. Whenever the planner expected few rows it
chose that lookup over the B-tree indexes and then read every message of the chat to sort them. On production plans
(2026-12-05) that was the generic plan of `open_chat`'s latest messages, the thread roots of
`list_unread_locators_for_chats`, and any small chat's newest messages. An expression index is only considered for a
query that names the same expression, so those readers now use their own indexes.

Keeping only `content` in the index (no chat key) was measured and rejected, for the reason above: a local copy with
3M messages, one 100k-message chat, an actor in 300 chats (p50 of 8, load 1 to 2.4):

| | Column key (before) | Expression key | Content only |
|---|---|---|---|
| search one chat, common word (5%) | 101 ms | 82 ms | 251 ms |
| search one chat, rare word | 36 ms | 38 ms | 244 ms |
| search 300 chats, common word | 118 ms | 113 ms | 355 ms |
| search 300 chats, word in 0.5% | 75 ms | 65 ms | 69 ms |
| search 300 chats, rare word | 52 ms | 61 ms | 47 ms |
| `list_unread_locators_for_chats`, 300 chats | 3933 ms | 168 ms | 161 ms |
| history page 1, 300-message chat | 16.3 ms | 4.8 ms | 4.2 ms |
| `open_chat`, 300-message chat | 15.9 ms | 9.0 ms | 9.2 ms |
| build, concurrently | 38 s | 37 s | 30 s |

Those columns had the chats first; the index as released puts the words first (next section).

### Words before chats

PGroonga hands a search to Groonga as one expression, its conditions in the index's column order: `chat_id = ANY (the
chats searched)` becomes `in_values(chat_key, ...)`, `content &@ words` a full-text match. With the chats first, Groonga
built the set of every message in the actor's chats (Groonga query log, 300 chats: 197,893 records) and only then
narrowed it by the words. Groonga checks a later condition row by row only when what is left is under 1% of the table
and at most 1,000 records (`enough_filtered` in Groonga's `table_selector.c`; environment-wide, not settable per
query). So the index is `(content, (chat_id || ''))`: the words find their hits first, and the chats are checked on
those (query log: 30 hits, 10 in the actor's chats, about 1 ms for the chat check).

Same 3M copy, one actor in 300 chats (p50 of 8; ms). Every variant returned the installed function's rows, in its order,
at limits 20 and 100:

| | Chats first, column key | Chats first, expression key | Words first (this index) |
|---|---|---|---|
| search one chat, common word (5%) | 81–89 | 70 | 69–90 |
| search one chat, rare word | 34–42 | 29 | 19–28 |
| search 300 chats, common word | 113–131 | 113 | 129–136 |
| search 300 chats, word in 0.5% | 64–74 | 63 | 52 |
| search 300 chats, rare word | 54–63 | 51 | 25–26 |
| `list_unread_locators_for_chats`, 300 chats | | | 160 |
| history page 1, 300-message chat | | | 2.1 |
| `open_chat`, 300-message chat | | | 5.1 |
| build, concurrently | | 35 s | 35–39 s |

Rare and mid words are 1.3 to 2.4 times faster. A common word across all chats is about 12% slower: its hits (150,224
for a word in 5% of messages) are matched first and the chats checked on those, where the chats-first order intersected
the actor's messages with the word. That case is still dominated by fetching and sorting the 9,404 hits in the actor's
chats. Plain `chat_id` readers keep their own indexes (their plans touch no PGroonga index).

Two costs remain that neither order removes:
- The words themselves. The tokenizer cuts letters into 2-grams, so a rare word that shares a 2-gram with a common one
  (`zephyrq` and `alpha` share `ph`) still walks that 2-gram's postings: 11 to 32 ms for the word alone on this copy.
  Lowering it means another tokenizer for Latin words, which changes what a search matches.
- `chat.history_floor` for every chat searched: about 9 ms for 300 chats. Computing it only for the chats with hits
  saved 4 to 7 ms on rare words but tripled common ones (every hit is materialized), so it is not done here.

## Words across chats

The nine-argument `chat.message_search_as` RPC accepts two independent flags alongside existing filters in `p_kinds`:

- `relevance` ranks before limiting only for a word search with `p_chat_id IS NULL`. A single chat or a search
  without words keeps its original ordering and paging.
- `non_system` excludes system notices before the limit, with or without ranking. It does not change visibility rules.

Without either flag, people and agents get the same rows, fields and order as before, including matching notices
and the original limits (default 20, clamped to 1–100). The new desktop sends both flags for global words;
the agent tool sends only `relevance`, so it still includes notices.

Ranked search uses the group index across the reader's chats, including requested topics.
Neither the last message of a group nor the newest page bounds relevance. The result still has at most 100 rows.
The score uses the client's weights: twice the match level (3 for a whole phrase, 2 for an embedded phrase,
1 for separate words), up to 1.5 for recency with a 14-day half-life, 1 for a call and 0.5 for a pinned chat or DM.
The server scores indexed text (for an attachment, its name and caption; for a voice message, its name and transcript), not client-rendered Markdown or resolved display names.
Common words cost more because ranking can consider hits beyond the newest page.

## Walked newest first, then the index (20261209100300)

A search shows the newest 20 matches. When the words are common, they are near the top, and reading the newest messages
finds them after a few hundred rows. When they are rare, the index finds every hit at once, and there are few. The
index alone is slow for common words (it fetches every hit before keeping 20: 33,386 hits, about 500 ms, for one word
in a group of 79 topics); the walk alone is slow for rare ones (it reads everything).

So `chat.message_search_as` walks first and asks the index only when the walk has shown the words are rare:

- One chat walks its messages by `seq` (`idx_messages_chat_seq_alive`). A group with its topics, or every chat, walks
  `chat.message_search_docs` by `(group_id, created_at DESC, seq DESC)`: a group and all its topics in one stream, so
  one index scan reads them in the order the search returns them. Across groups, the group with the latest message goes
  first, and the walk stops once a page matches and no group left has a message newer than the page's oldest.
- The rows are matched one by one, and a group's walk stops at its page's last match. Once the search has read 64
  rows, the rows read so far predict how many a page needs; when that is past the budget of 640 rows (or nothing has
  matched), the index answers the whole search. Matching a row in the walk costs about as much as fetching a few index
  hits, so a word the walk would need more than 640 rows for is one the index answers faster.
- With a kind, the walk reads only that kind's messages (`messages_kind_created_idx`), chat by chat, with a budget of
  5,000.
- Starred: the person's starred messages are read first and the words checked on them; the index is not asked.
- The index: `chat.message_search_docs_words_idx`, asked only in the partitions of the groups searched, keyed by the
  group when the search covers groups and by the chat when it reads one chat.

The words match `chat_private.message_read_text(content, content_type, annotations, retracted_at)`: the composer text
followed by its comments, until the message is retracted. The documents store it as `body`; the single-chat walk and the
stars compute it; history and search show it as the content.

`chat.message_search_docs` exists because `chat.messages` has no column naming a message's group, and adding one would
update every stored message under the table's `BEFORE UPDATE` triggers. It is partitioned by group so that a group's
words are looked up in an eighth of the index, keyed by the group instead of each of its topics: on a copy of a test database
(1.15M messages), a rare word in a group of 79 chats went from about 180 ms (p95, one index over `chat.messages`) to
38 ms. One trigger writes a message's row on insert and rewrites its `body` when the content, kind, comments or
retraction change (an upsert, so a change during the fill is not lost). Nothing updates a message's chat, `created_at`
or `seq`; a hard delete cascades, and a soft delete is checked on `chat.messages`.

## Measurements

A disposable local database (supabase/postgres 17.6.1.134 on a slow shared host: one core is about a quarter of a
current server's), synthetic messages with the length distribution of a real deployment, top 100 newest, p50 over
7 to 15 runs. "Visible" is the messages in the actor's 300 chats.

| Words | Hits | Before, 1M rows / 100k visible | After, 1M / 100k | After, 2M / 600k |
|---|---|---|---|---|
| one Chinese character, common | 35% | 3210 ms | 245 ms | 801 ms |
| two Chinese characters, common | 35% | 3177 ms | 246 ms | 847 ms |
| two Chinese characters | 1–2% | 3446 ms | 34 ms | 133 ms |
| four Chinese characters | 1–2% | 3302 ms | 36 ms | 159 ms |
| four Chinese characters, rare | 50 rows | 3422 ms | 33 ms | 111 ms |
| an English word | 2% | 3232 ms | 73 ms | 223 ms |
| two letters | 2% | 3143 ms | 38 ms | 136 ms |
| mixed (`CI 分支`) | 0.5% | 3437 ms | 68 ms | 197 ms |
| words that are nowhere | 0 | 3157 ms | 32 ms | 103 ms |
| one letter | 81% | 3012 ms | 710 ms | 2419 ms |

The index and `ILIKE` returned the same number of rows for every query above. The time now has two parts: about
0.17 ms per thousand visible messages on that host (the old read was about 9 ms per thousand on a real deployment), and
about 4 µs per hit, spent fetching every hit before the newest 100 are kept. Words that match a large share of the
actor's messages are therefore still the slow case. Larger sizes (1M visible, 5M rows and up) were not measured;
from the two sizes above, 1M visible is about 170 to 250 ms for uncommon words on that host.

One chat alone (2M rows, 2,000 in the chat): 7 to 13 ms for uncommon words, about 40 ms for common ones.

## Cost

- Index size: 918 MB per million messages of about 300 characters (the table itself: 1.6 GB). The dropped
  `search_vector` GIN index was 674 MB for the same rows.
- Writes: an insert into `chat.messages` went from 0.28 ms to 0.58 ms (indexes only, triggers off, same host).
- Build: 95 s per million messages, concurrently; messages are sent meanwhile.
