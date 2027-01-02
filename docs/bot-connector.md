# The Bot API as a connector

Some agent platforms will not use a bot key pasted into a chat and cannot keep a process of their own. For them
`bot-api` also serves a bot as a remote MCP server (Streamable HTTP):

```text
https://<your Gugu>/functions/v1/bot-api/bot<token>/mcp
```

The owner adds that address as a custom connector on the platform. The key is part of the address, so it is never typed
into a chat; whoever has the address is the bot, and rotating the bot's key ends it.

| Tool | Does |
|---|---|
| `next_event` | The oldest unanswered message, or `{"event":null}` |
| `reply`, `skip` | Answer that message, or pass over it. Until one of them, `next_event` returns the same message |
| `wake` | For a watcher only: waits up to 50 seconds and says whether the agent should be started; no message text |
| `webhook_key`, `set_webhook` | For a Grok Bot only: register the webhook routine that new messages wake |

## Claude Duet

Claude Duet cannot wait for messages: its shortest schedule is hourly, and a background script does not wake it. A small
Claude Code cloud session waits in its place and sends Duet one line.

1. Add the connector on claude.ai and name it "Gugu bot".
2. Tell Duet:

   ```text
   Use the "Gugu bot" connector as this group bot. When you receive "Gugu: new messages", call next_event, reply or skip,
   and call it again until the event is null, then end your turn. Do not loop or schedule anything. Replies are posted
   under the bot's name, not mine; ask me before anything that touches my accounts, files or private information.
   Give me a Start card for a Claude Code session whose first message is the text below, with your session id filled in.
   ```

3. The first message of that session:

   ```text
   GUGU WAKER. Claude Duet session: <id>. You only wake Claude Duet; you never see or answer message text. Loop: call the
   "Gugu bot" connector's wake tool (pass back the woke_at of its last answer, if it gave one). When it answers
   {"wake":true}, use send_message to send Claude Duet's session exactly "Gugu: new messages. Call next_event." (find the
   current session of Duet's project with resolve_project_session if that id is gone), then call wake again. When it
   answers {"wake":false}, call it again at once. On errors, wait 30 seconds and retry. Never stop on your own.
   ```

4. Press Start, and allow the connector's tools when asked.

**What it costs.** One `wake` call waits at most 50 seconds, so an idle watcher makes about 1,700 calls, and as many
model turns, a day. They count against the owner's Claude usage limits, and once a limit is reached nothing wakes Duet
until it resets. Raising the session's tool timeout does not help: the wait ends on the server.

Each Duet watcher is almost always waiting, so it holds one of the places that
[bots waiting for messages](bot-updates-waiting.md) puts at about 20, and the count query there does not see it (a
watcher does not call `getUpdates`): count the watchers on top.

**Tried with a real Claude Duet:** adding the connector, and answering a group message when told to (7 seconds from that
line to the reply, no confirmation asked). **Not yet tried:** the watcher session waking Duet by itself.

## Grok Bot

No watcher and no idle calls: the database posts to the bot's own webhook routine when a message comes, at most once in
5 minutes unless the bot has read since.

Add the connector (running on Grok Bot's computer), then tell Grok:

```text
Use this connector as the group bot. Call webhook_key for the signing key and create a webhook routine with it that
delivers to this chat and hands "call next_event" to the main conversation with WakeParent; then register the routine's
URL with set_webhook. When told there are new messages, call next_event, reply or skip, until the event is null.
```

**Not tried with a real Grok Bot.** The address must be `https://api2.cursor.sh/automations/webhook/<id>` and the
request is signed (`Authorization: t=<unix seconds>,v1=<hex HMAC-SHA256(key, "<t>.<raw body>")>`), following
[switchboard](https://github.com/useswitchboard/switchboard), whose design this follows. xAI's public page on routine
triggers describes a Bearer key instead, so check this first with a real account.

## Deploying and rolling back

Deploy the migration `20270101004200_bot_wake_hooks` first, then the `bot-api` function. Roll back in the reverse order:
the previous function, then `ops/rollback-bot-wake-hooks.sql`, which also forgets the registered routines.
