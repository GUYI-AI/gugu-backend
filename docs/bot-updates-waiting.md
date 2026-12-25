# Bots waiting for messages

A bot that calls `getUpdates` with a timeout is held by the `bot-api` edge function until a message for it is committed,
for at most 50 seconds. This page says how many bots that holds for, how to count them, and how to deploy and roll it back.

## How many are waiting now

```sql
SELECT count(*) FROM chat.bot_polls WHERE wait_id IS NOT NULL AND wait_until > now();
```

Bots that call without a timeout are not counted. A bot that hung up early is counted until its wait would have ended.

## When to move the waiting out of the edge function

**When more than 20 bots wait at once.** Then hold the waits in an always-running service, such as `services/files`,
instead of the edge function; the database side stays as it is. Nothing raises an alarm at that number: whoever runs the
installation sees it with the query above, so run it before a large batch of bots is connected and after a restart that
bots complain about. What bots see beyond it is the 503 below, more of them the more are waiting.

Measured on 4 cores and edge-runtime v1.74.1 and v1.74.3, restarting the function container while every bot was
waiting, three times per version:

| Bots waiting | Bots that got one 503 after the restart | Longest delay of a message sent around the restart |
|---|---|---|
| 20 | 0 to 5 | 13.0 s |
| 30 | 17 to 26 | 13.0 s |
| 40 | 27 to 36 | 12.9 s |
| 50 | 40 to 44 | 13.7 s |

At every size no message was lost or handed out twice, no bot got a second 503, and the last 503 came about 12
seconds after the restart. The 503 comes from the runtime: after a restart it starts one worker per core at a time, and a
request that finds none free is refused after 10 seconds. A waiting request keeps its worker busy, so more waiting bots
mean more refusals. In an earlier run with 100 bots, before starting a worker was made cheaper (#29), one
worker reached its CPU limit after a restart and cut off 74 waits at once.

Libraries call again after such a 503 on their own (checked with grammY and python-telegram-bot), and the message is still
there for that call.

## Known limits

- Realtime drops what exceeds its events per second; the bot then gets the message when its wait ends and it calls
  again. See [Realtime limits](realtime-channel-limits.md).
- A bot confirms messages under its group's message lock. While other transactions hold that lock open (four senders, up
  to 0.3 seconds each, in the test) single messages took 2 to 4 seconds. An ordinary send holds it for milliseconds.

## Deploying and rolling back

Deploy the migration `20261225113000_bot_get_updates_waits` first, then the `bot-api` function. In between, bots see what
they saw before: every call is answered at once, and a call within 30 seconds of the last gets 429. Not the
other way round: the old database never signals the new function, so a message that comes during a wait is only found by
a later call, and a bot that calls again soon after an answer gets 429.

Roll back in the reverse order: the previous `bot-api` function first, then
`ops/rollback-bot-get-updates-waits.sql`. Bots return to one call every 30 seconds. No message is lost either way.
