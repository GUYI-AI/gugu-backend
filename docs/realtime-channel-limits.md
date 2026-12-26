# Realtime limits for channel delivery

Channel delivery has every signed-in member join one summary channel per group they belong to, plus their own
channel and the conversation they have open. Each join runs one authorization query. Five settings of the
self-hosted Realtime tenant decide whether that holds up; the defaults do not.

| Setting | Where | Default | Set to | Why |
|---|---|---|---|---|
| Channels per connection | `max_channels_per_client` | 100 | 2000 | One summary channel per group, without a cap. A join over the limit is refused, and the client reports it as an error |
| Joins per second | `max_joins_per_second` | 100 | 2500 | Mass reconnects: online users × (groups + 3) joins. Realtime `v2.177.1` and later no longer read it |
| Events per second | `max_events_per_second` | 100 | to be set from load tests | Counted per delivered message, so per subscriber: a group with 500 members online that gets 4 messages a second already reaches 2000 |
| Users per channel | `max_concurrent_users` | 200 | 20000 | Counted per channel. Below the size of the largest group's online membership, joins are refused |
| Authorization connections | `db_pool` in the settings of the tenant's `postgres_cdc_rls` extension | 1 | 30 | Each join's policy check uses one. With 1, a reconnect of 1,000 members of 20 groups each timed out entirely on a local stack |

Realtime drops what is over events per second; it does not queue it. A bot waiting in `getUpdates` with a timeout is
woken by one such event per edge-function worker that holds waits. At the default of 100, a busy project can lose that
wake: the bot then gets its message when its wait ends (50 seconds at most) and it calls again. The message itself is
not lost.

## Realtime version

Run Realtime `v2.148.2`: the first release with the join fix below (supabase/realtime#2414). Checked on it, against a
local stack: who may join is decided at join and when a client hands over a new token, as before; seeding off keeps
the tenant row across restarts and image changes; the limits and `db_pool` apply; delivery to a 200-member group stays
at about 13 ms after commit (p99 83 ms). `v2.180.0` behaves the same on all of these but spends about 1.7 times as
much database time per join, so its reconnect limit is lower (see below).

Before upgrading, read the version the running Realtime container actually has (its image tag), not the one a
deployment file pins: they have differed. Write both down with the upgrade, and plan from the running one.

## One method: seeding off, the tenant row created once

All five live in Realtime's own tenant row (`_realtime.tenants` and `_realtime.extensions`), and nowhere else. Run
Realtime with `SEED_SELF_HOST=false`. With seeding on, its start script runs `priv/repo/seeds.exs` on every start,
which deletes the tenant row and inserts it again without `db_pool` and with the limits taken from the container's
environment, so any setting made on the row is lost at the next restart.

Changes go through Realtime's management API, which validates them, encrypts the database password in the extension
settings, and applies them to the running nodes. Every request carries a JWT signed (HS256) with Realtime's
`API_JWT_SECRET`, sent as `Authorization: Bearer <jwt>`.

### The first time

A deployment that has never run with seeding on has no tenant row. Create it with a `PUT`; the same request creates
the row, runs the tenant's migrations, and from then on the row is kept across restarts:

```http
PUT /api/tenants/<tenant>
{"tenant": {
  "name": "<tenant>",
  "jwt_secret": "<the project's JWT secret>",
  "max_channels_per_client": 2000,
  "max_joins_per_second": 2500,
  "max_events_per_second": <from load tests>,
  "max_concurrent_users": 20000,
  "extensions": [{"type": "postgres_cdc_rls", "settings": {
    "db_name": "postgres", "db_host": "<database host>", "db_port": "<port>",
    "db_user": "supabase_admin", "db_password": "<password>",
    "region": "<region>", "poll_interval_ms": 100, "poll_max_record_bytes": 1048576,
    "ssl_enforced": <true|false>, "db_pool": 30
  }}]
}}
```

A deployment that has been running with seeding on already has the row the seeds wrote. Set `SEED_SELF_HOST=false`,
restart Realtime once, then make the change below.

### Changing a setting later

A limit: `PUT` the same path with only that field, for example `{"tenant": {"max_events_per_second": 5000}}`.

`db_pool`: the extension's settings are replaced as a whole, so the `PUT` carries all of them, as in the first-time
request, with the new `db_pool`; a request with `db_pool` alone is refused (422). The change stops the tenant's
database connections, and the next join opens them with the new pool, without a reload.

Do not edit the rows with SQL: the running nodes keep the tenant cached and do not see the change until
`POST /api/tenants/<tenant>/reload`, which disconnects every user of the tenant.

Measured on a local stack with Realtime `v2.130.0`: a `PUT` of `db_pool` 12 gave 12 `realtime_connect` connections
after the next join, with no reload, and 12 again after a restart with seeding off; a `PUT` of a single limit changed
only that column.

## Known limit: everyone reconnecting at once

When every signed-in member connects at the same moment (a deploy, a network outage), each joins its own channel
and one summary channel per group. This is the known upper limit of one Realtime node on one database; it is to be
dealt with when the product reaches that scale, and nothing in the product works around it today.

Measured on one 16-core machine running the clients, Realtime and Postgres (a local stack, synthetic accounts, 21
channels per client, `db_pool` 30, a fresh node for each cell). "k" is how many joins a client keeps in flight; the
client does not limit it today (unbounded).

| Clients × 21 joins | v2.130.0 unbounded | v2.130.0 k=1 | v2.148.2 unbounded | v2.148.2 k=1 | v2.180.0 unbounded | v2.180.0 k=1 |
|---|---|---|---|---|---|---|
| 1,000 | all joined, 25 s | 26 s | 22 s | 21 s | 30 s | 31 s |
| 2,000 | every client dropped | 65 s | 43 s | 43 s | every client dropped | 67 s |
| 4,000 | — | — | every client dropped | 103 s | every client dropped | 141 s |
| 10,000 | — | — | every client dropped | every client dropped | — | — |

- **How it fails.** A client's joins queue on its socket, and its heartbeat replies wait behind them. Once a storm
  lasts past two heartbeat intervals (about 50 s with the 25 s default), every client drops its socket and
  reconnects into the same storm. One join in flight per client removes that, up to the point where the clients'
  joins together overflow the authorization pool (`IncreaseConnectionPool`): 10,000 clients failed that way.
- **Before v2.148.2 every join scanned every channel of the tenant.** The per-connection channel limit counted a
  client's channels with `Registry.count_match` over one key shared by the whole tenant, in a registry with one
  partition, and the cleanup of closed channels scanned the same way, so stale entries piled up across storms
  (160,000 entries, 203 ms per join, measured). Upstream replaced the count with the socket's own channel count in
  [supabase/realtime#2414](https://github.com/supabase/realtime/pull/2414) (commit `1816c38c`), first released in
  `v2.148.2`. Joins per second then stay flat as channels grow (about 970 per second here).
- **The database is the next limit.** Each join runs its authorization in Postgres: about 6.7 ms of database time per
  join in `v2.130.0` and `v2.148.2` (a probe insert and the policy select), 11.4 ms in `v2.180.0`, which moved it into
  one function, `realtime.authorize()`. More Realtime nodes do not change this; they share the database.

Join-related changes after `v2.143.3`, for whoever upgrades:
- `v2.148.2`: the channel count above (#2414).
- `v2.153.0`: a per-socket join bucket (`socket_join_limit` feature flag), refilled at `CLIENT_JOINS_PER_SECOND`.
- `v2.156.0`: a per-node join budget per tenant (`node_join_budget` feature flag): joins over it are refused and new
  connections get 429 while it is used up.
- Both flags are off unless set, globally (`_realtime.feature_flags`) or on the tenant (`feature_flags`).
- `v2.177.1`: the tenant's `max_joins_per_second` is no longer read (#2651).

## Verify

```sql
SELECT max_channels_per_client, max_joins_per_second, max_events_per_second, max_concurrent_users
  FROM _realtime.tenants WHERE external_id = '<tenant>';
SELECT settings->>'db_pool' FROM _realtime.extensions WHERE tenant_external_id = '<tenant>' AND type = 'postgres_cdc_rls';
SELECT count(*) FROM pg_stat_activity WHERE application_name = 'realtime_connect';
```

The last one counts the authorization connections once a client has joined: it must equal `db_pool`. Restart
Realtime once and run all three again: nothing may change.

Read `priv/repo/seeds.exs`, `lib/realtime/api/tenant.ex` and `config/runtime.exs` of the image version being deployed
before relying on this: they change between releases.
