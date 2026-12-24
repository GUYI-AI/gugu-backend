# Folder rules

Rules can be stopped at once with `ALTER TABLE chat.workspace_items DISABLE TRIGGER workspace_items_rules`, which locks
the folder alone.

A chat can restrict what is done in its folder with rules written in a small language:

```
# contracts are dated PDFs and are kept
match "/contracts/**" {
  deny create, rename if kind != "folder" && !name.matches(r"^[0-9]{8}-.+\.pdf$") : "Name contracts 20261204-title.pdf"
  deny delete unless actor.role in ["owner", "admin"]
}
```

## Where rules are checked

The folder is the index `chat.workspace_items`. Every writer of it passes its row triggers: the `workspace_*_as`
functions, attachments, device publication, and the file service's own statements. Rules are checked by one more trigger
there, `workspace_items_rules`, so no writer evaluates rules itself and a new one cannot forget to. It fires after
`workspace_items_place`, on the stored, de-duplicated name.

A chat without rules pays one primary-key probe per folder write.

`.appdata` at the top (any case) is where Apps keep the data file they name for a chat (`.appdata/<App id>/`), and no
rule sees it (20261207120000): a path under it is outside every block's scope. Moving a file in from a folder a rule
covers is leaving that folder and is checked as such; what is made, renamed, moved or deleted inside it is not checked.
A folder of that name anywhere else is an ordinary folder.

## The language

```
rules     := block*
block     := "match" path "{" statement* "}"
statement := "deny" operation ("," operation)* [("if" | "unless") condition] [":" message]
operation := "create" | "rename" | "move" | "delete"
```

`#` starts a comment. Strings are `"..."` or `'...'` with the escapes `\\ \" \' \n \t \r`, or raw (`r"..."`, no escapes),
which is how a regular expression is written.

**Statements only refuse.** A write goes through when no statement that applies refuses it. Statements have no order and
no precedence, and they are checked on top of what the folder already requires (membership, whose file it is, read-only
files, the system folder): a rule never grants anything. `deny X unless C` refuses when `C` is false, which is how
"must" is written. The message after `:` is what people are told.

**Paths.** `"/a"` is that entry itself, `"/a/*"` what is directly in it, `"/a/**"` everything below it, `"/**"` the whole
folder. `*` stands for one whole segment and `**` is last. Literal names match in any case, as the folder itself treats
two names that differ only in case as one.

**Operations are seen from each block's scope.** For one entry going from an old path to a new one:

| in scope before | in scope after | the block sees |
| --- | --- | --- |
| no | yes | `create` |
| yes | no | `delete` |
| yes | yes, another name | `rename` |
| yes | yes, another parent folder | `move` |

So moving a file out of a scope is `delete` there (a `deny delete` is not escaped by moving the file away first), moving
one in is `create` (a naming rule is not escaped by making the file elsewhere), a copy is `create` where it lands, and
renaming a folder that a `/**` block names takes every entry below it out of that scope. A folder that is moved or
renamed is checked for every entry below it; entries that stay inside a scope are not themselves moved or renamed.
Deleting a folder deletes its entries one by one, each checked. Folders are entries: a rule about file names exempts
them with `kind != "folder"`.

**Conditions** are a strict subset of [CEL](https://cel.dev). Every condition is valid CEL with the same meaning; what
is outside the subset is refused when rules are saved.

| | |
| --- | --- |
| literals | strings, integers, `true` / `false`, lists of string or integer literals |
| operators | `&&` `\|\|` `!` `==` `!=` `<` `<=` `>` `>=` (ordering: integers only) `in` |
| string methods | `matches(r"regex")` `startsWith(s)` `endsWith(s)` `contains(s)` `size()` |

| variable | type | |
| --- | --- | --- |
| `name`, `path` | string | the entry where the block sees it: `/contracts/20261204-a.pdf` |
| `ext` | string | lower case, without the dot; `""` when the name has none |
| `kind` | string | `file`, `document` or `folder` |
| `size` | int | bytes; 0 for a folder or when not known |
| `old.name`, `old.path` | string | before a rename or a move; otherwise the same as `name`, `path` |
| `actor.kind` | string | `human`, `agent` or `system` |
| `actor.role` | string | the actor's role in the chat: `owner`, `admin`, `member`, or `""` |
| `actor.id` | string | |
| `actor.is_creator` | bool | the actor made the entry, or owns the agent that did |

**Regular expressions** run on PostgreSQL's engine, which is not RE2 (CEL's). Only what both read the same way is
accepted: no back-references, look-around, word boundaries, Unicode or POSIX classes; `(?i)` only at the very start;
`\d` `\w` `\s` are rewritten to their ASCII sets (as RE2 reads them, whatever the database locale); a counted
repetition goes up to 64 and the counts of one expression multiply to at most 1000. A match is unanchored, as in CEL.

## Who acts

`chat.workspace_actor_for`, which every `*_as` function calls to prove its caller may act as that user, leaves the actor
in the transaction (`chat.workspace_actor`). A new row's actor is its `created_by`. A write that names nobody is
`system`: it has no role, so rules that do not look at the actor still apply to it and exceptions by role do not.
Deleting a chat takes its folder with it and is not checked. The actor is looked up only for rules whose conditions read
it (the program lists the variables its conditions read, taken from the parsed tree); a condition that cannot be answered
(a variable missing from what it was given) refuses, never passes.

A file a device keeps is published under the device account (`chat.file_device_publish` takes no actor), so an agent's
file published that way is seen as its owner's: rules that look at `actor.kind` do not tell them apart on that path.

Rules bind everyone, the chat's owner included. An exception is written in the condition.

## Saving and reading

- `chat.workspace_rules_get_as(chat, as_user)` → `{ chat_id, rules, revision, updated_at, can_edit }`. Every member reads.
- `chat.workspace_rules_set_as(chat, as_user, rules, expected_revision)` replaces the whole text; `''` ends the rules.
  A group's owner and admins save; in a direct or AI chat either member does. A topic has its source chat's rules.

| HINT | when |
| --- | --- |
| `workspace_rule_denied` | a rule refused a write; DETAIL is JSON `{ op, path, match, line, rule, message }` |
| `workspace_rule_folder_too_large` | a folder of more than 5000 entries moved or renamed while rules are in force |
| `workspace_rules_syntax` | the text does not parse; DETAIL is JSON `{ line, column, message }` |
| `workspace_rules_conflict` | the rules changed since `expected_revision`; DETAIL is the revision now |
| `workspace_rules_not_yours` | the caller may not change this chat's rules |

Rules are parsed and type-checked when saved and stored as a tree (`chat.workspace_rules.program`); the trigger walks
that tree. A stored rule is data: nothing is built into SQL text or executed. Existing entries are left alone: a rule is
checked when something is done, never against what is already there.

Bounds, checked on save: 16 KB of text, 32 blocks, 64 statements, 64 nodes and 16 levels per condition, 256 characters
per regular expression, 200 per message.

## Cost

Time PostgreSQL spends in `workspace_items_rules` per folder write, from `EXPLAIN ANALYZE`
(`tests/integration/service/folderRulesCost.test.ts`), measured 2026-12-05 on a shared 16-core test VM whose single core
is about 3.5 times slower than the CI runner:

| | per write |
| --- | --- |
| a chat without rules | 0.03 ms |
| ordinary rules (2 blocks, 3 statements, one regular expression) | 0.25 ms |
| rules that look at the actor (role, kind, is_creator) | 0.33 ms |
| the largest rules a chat can save (64 statements of 63 nodes, all evaluated) | 19 ms |

Renaming a folder of 5000 entries, each leaving one scope and entering another: 0.68 s. Saving the largest rules: 0.76 s.
Regular expressions that make a backtracking engine crawl (`^(a+)+$`, `^(a|aa)+$`, `^(?:.*a){20}$`, …) on a
255-character name that does not match: under 0.02 ms each, 1.0 ms for `^(a{1,10}){1,64}b$`.

## Tests

`tests/integration/service/folderRules.test.ts`: the language (messages, bounds, the regular-expression subset); 1200
generated condition evaluations compared with a CEL implementation (`@marcbachmann/cel-js`); who reads and saves;
scopes; each way into the folder (documents, folders, placed files, message attachments, forward and share, device
publication, direct writes). `folderRulesRollback.test.ts`: the rollback script, and the release installed again after it.
