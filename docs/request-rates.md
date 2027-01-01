# Request rates

Every request made with a sign-in passes `identity.request_gate()`, PostgREST's pre-request. Each write is counted
against the rate of its endpoint, per account. **Nothing is refused yet**: every tier has `enforce = false`.

## Tiers

`identity.rate_tiers` holds the numbers: at most `per_minute` in any minute and `burst` in the part of a minute that
rate gives it (200 of 600 a minute is 200 in any 20 seconds).

| Tier | A minute | Burst | Used by |
|---|---|---|---|
| `default` | 600 | 200 | every table write, and every function with no other tier |
| `send` | 60 | 30 | sending a message |

These first numbers are guesses, to be set from the counts. A function states its tier in the migration that creates
it: `SELECT identity.rate_limit('schema.name', 'send');`. CI fails for a function without one.

## Refusing

`UPDATE identity.rate_tiers SET enforce = true WHERE tier = '...'`. A request over the rate is then answered

```
HTTP 429
Retry-After: 12
{"code": "PT429", "message": "rate_limited", "details": "Retry after 12 seconds", "hint": null}
```

and nothing of it happens.

## What is not counted

- Reads: GET, and calls to STABLE or IMMUTABLE functions. Their transaction cannot write.
- Requests with the anonymous or service key: they name no account.
- A request whose transaction fails. Its count goes with it, so this does not slow down a client that repeats a
  failing call.
- Requests running at the same moment do not see each other, so a limit can be passed by about as many as run at once.
- Edge functions, the file service, sign-in, Storage and Realtime (`tests/unit/serverEntries.test.ts`).

## Reading the counts

`identity.request_log` is rolled up into `identity.request_minutes` every minute, and kept 14 days. Account, endpoint
and time only; nothing of a request's content. `refused` is what the numbers in force then would have refused (once a
tier refuses, refused requests are no longer recorded here).

```sql
SELECT endpoint,
       count(DISTINCT account) AS accounts,
       percentile_disc(0.5) WITHIN GROUP (ORDER BY requests) AS p50,
       percentile_disc(0.99) WITHIN GROUP (ORDER BY requests) AS p99,
       max(requests) AS max,
       sum(refused) AS refused,
       count(DISTINCT account) FILTER (WHERE refused > 0) AS accounts_refused
FROM identity.request_minutes
WHERE minute > now() - interval '7 days'
GROUP BY endpoint
ORDER BY max DESC;
```
