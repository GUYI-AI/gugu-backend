# Free plan limits and troubleshooting

Companion to [self-hosting.md](self-hosting.md). Check [current pricing](https://supabase.com/pricing), [billing and quotas](https://supabase.com/docs/guides/platform/billing-on-supabase) and [Auth rate limits](https://supabase.com/docs/guides/auth/rate-limits) before choosing a plan.

## Supabase free plan

| Resource | Free plan | What it means for Gugu |
| --- | --- | --- |
| Active projects | 2 across organizations where you are an owner or administrator | Paused projects do not count |
| Inactivity | Paused after 1 week | Clients cannot connect until you restore it in the dashboard |
| Database size | [500 MB for the whole organization](https://supabase.com/docs/guides/platform/database-size#fair-use-database-size-restriction) | A new Cloud installation measured 125 MiB, and 187 MiB after 41 messages in 14 groups. It keeps growing with use. [Check your usage](#check-database-size). |
| File storage | 1 GB, max 50 MB per file | Attachments and avatars. Gugu's own buckets cap attachments at 25 MB and avatars at 5 MB |
| Egress | 5 GB + 5 GB cached | Attachment downloads count here |
| Edge Function invocations | 500,000 / month | Attachment upload, commit and download, server sign-in |
| Realtime | 200 concurrent connections, 2 M messages / month, 256 KB per message | Roughly one connection per running client |
| Monthly active users | 50,000 | — |
| Built-in email | 2 emails / hour, organization members only, default templates | Not usable for sign-in; [configure SMTP](self-hosting-smtp.md) |
| Backups | None | Export your data yourself if it matters |

## Check database size

Check the database after setup and again as people use it. Message search has [one index on a new server](message-search-index.md); servers installed before release `20261225125000` have eight, one for each partition by group, and keep them. There, a few messages across several partitions can use more space than many messages in one group. The table says which one each measurement had.

| Installation | Data at measurement | Search indexes | Current database |
| --- | --- | ---: | ---: |
| Supabase Cloud, free plan | Fresh install, no users | 1 | 125 MiB |
| Same Cloud database | 6 accounts, 41 messages in 14 groups | 1 | 187 MiB |
| Supabase Cloud, free plan, older release | 2 accounts, 53 messages and a few small files | 8 | 346 MiB |
| Supabase Docker, Postgres 17, PGroonga 3.2.5 | Fresh install, 554 releases, no users | 8 | 245 MiB |
| Same Docker database | 2 accounts, 53 sends in one group, 1 system message and 1 direct message | 8 | 334 MiB |
| Same Docker database | 32 more groups with one message each, all 8 search partitions in use | 8 | 589 MiB |

These are snapshots. The older Cloud measurement used 552 releases with an installation check skipped, so it is not a clean-install baseline. Only the Docker host exposed the underlying files. At the last measurement, 132 PGroonga files had a combined apparent length of 548 MiB and occupied 30 MiB of allocated disk blocks. PostgreSQL [counts file lengths](https://doxygen.postgresql.org/dbsize_8c_source.html) in `pg_database_size`. Adding up table and index relation sizes can miss these files. The Cloud filesystem, a full billing cycle and the point at which a particular project would exceed its quota were not measured.

Run this query in the SQL editor. The first result column matches the scope of the examples. The second includes the other databases in the project's Postgres cluster. Both use MiB (1,048,576 bytes).

```sql
select round(pg_database_size(current_database()) / 1048576.0, 1) as current_database_mib,
       round(sum(pg_database_size(datname)) / 1048576.0, 1) as cluster_mib
from pg_database;
```

The [plan table](https://supabase.com/docs/guides/platform/billing-on-supabase) lists 500 MB per project, but for [fair-use enforcement](https://supabase.com/docs/guides/platform/database-size#fair-use-database-size-restriction), Supabase **adds up the organization's projects** and considers the daily average over the billing period. Check the organization's usage dashboard for the applicable allowance and actual usage. Sustained excess can lead to HTTP 402 responses. The separate per-project disk limit can put a database into read-only mode.

Avoid removing search indexes to save space. Search relies on the partitioned indexes. The migration that installs the search reader checks these indexes when it runs. Once the migration is recorded in the ledger, rerunning setup skips it and its checks. In a separate Docker comparison with the same eight index definitions, the PGroonga `SMALL` and `MEDIUM` flags did not reduce the measured database size.

## Troubleshooting

| Symptom | Cause | Fix |
| --- | --- | --- |
| `pnpm setup` changes your shell profile, or says `Unknown option: 'client-dir'` | `setup` is a built-in pnpm command | `pnpm run setup` |
| Setup: `Set SUPABASE_ACCESS_TOKEN locally` | No personal access token in the environment | Create one (guide step 2) and export it |
| Setup: `Supabase Management API ... HTTP 401/403` | Token expired, or scoped to another project | Create a token scoped to this project with Full access |
| Setup: `Use a new dedicated project` | The database already has Gugu or other schemas | Use a new, empty project |
| Setup prints `WARNING: sign-in emails do not contain the 6-digit code yet` | No custom SMTP; the free plan blocks template edits with the built-in sender | Configure SMTP, run setup again |
| Sign-in: "too many requests" right away | Built-in sender's 2 emails / hour, or the same address asked within 60 seconds | Configure SMTP and raise the email rate limit; wait 60 seconds between codes |
| Sign-in: `Email address not authorized` | Built-in sender only mails members of your Supabase organization | [Configure SMTP](self-hosting-smtp.md) |
| Sign-in: email address rejected | Supabase rejects some domains, e.g. `example.com` | Use a real address |
| Email arrives with a link but no code | Templates were not updated | Configure SMTP, re-run setup, or add `{{ .Token }}` to the Magic Link and Confirm Signup templates |
| The code is 8 digits, the client accepts 6 | Project default OTP length is 8 | Re-run setup (sets 6) or set the email OTP length to 6 in the Email provider settings |
| Client from source: `dev-app.sh` fails in `verify-dev-native` with `pty.node: No such file` | Native modules not built for Electron yet | `pnpm rebuild:native` |
| Clients stop connecting after a quiet week | Free project paused | Restore it in the dashboard |
| A local agent does not answer | The agent CLI is not signed in on this machine | Sign in to that CLI (e.g. run `claude` once) or pick another installed CLI |

Function logs: dashboard → Edge Functions → `attachments` / `server-login` / `group-webhook` / `bot-api` / `account-deletion` / `face` / `server-info` → Logs. Auth logs: Logs → Auth.
