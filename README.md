# Gugu backend

English | [简体中文](README.zh-CN.md)

The community backend of [Gugu](https://github.com/GUYI-AI/gugu): identity, messaging, sync, device communication, permissions and file services, running on your own Linux server or Supabase project. The released Gugu apps connect to it, and no license key or activation is involved. The client is open source too ([GUYI-AI/gugu](https://github.com/GUYI-AI/gugu), modified Apache 2.0). The maintainers' hosted services (official models, cloud computers, payments, mobile push) and team organization accounts are not in this repository and a community installation runs without them; see [what that means for your server](https://github.com/GUYI-AI/gugu#open-source-and-self-hosting).

Licensed under the [GNU Affero General Public License v3.0](LICENSE). The client library in [`packages/files-core`](packages/files-core) is licensed separately under the [Apache License 2.0](packages/files-core/LICENSE). Attribution notices are in [NOTICE](NOTICE).

## Install on your own Linux server

Follow the [Linux guide](docs/self-hosting-linux.md) to prepare a private copy of the supported Supabase Docker template. Run `pnpm run setup:linux --stack-dir /path/to/stack` to install or upgrade. Then choose **Connect to your own Gugu** on the sign-in screen of the released app and enter the server address. Add `--client-dir /path/to/gugu` only if you have the client source checkout on this machine.

## Install on your own Supabase Cloud project

Step-by-step guide: [docs/self-hosting.md](docs/self-hosting.md); SMTP setup: [docs/self-hosting-smtp.md](docs/self-hosting-smtp.md); free plan and troubleshooting: [docs/self-hosting-free-plan.md](docs/self-hosting-free-plan.md).

You need Node 24, pnpm 10.28.2, your own Supabase account and a brand-new dedicated Postgres 17 project.

```sh
pnpm install --frozen-lockfile
# Set SUPABASE_PROJECT_REF and SUPABASE_ACCESS_TOKEN locally; never paste them into chat or commit them.
pnpm run setup
```

The tool checks that the project is empty, installs the foundation in one transaction and then the later releases in order; it configures the API schemas, deploys the `server-login`, `attachments`, `group-webhook`, `bot-api`, `account-deletion`, `face` and `server-info` functions, schedules attachment cleanup, and prints the server address. In the released Gugu app choose **Connect to your own Gugu** on the sign-in screen and enter that address. With `--client-dir /path/to/gugu` it also writes `.envs/local.env` for a client you build from source, and keeps that file's website, relay and package site settings. The client asks your server what it offers (`public.capabilities()`) and shows that, so no button leads to a service your server does not run. Models are configured in the client with your own Claude account or API key.

Re-running only accepts an installation with matching versions and digests; an unknown schema or a different installation digest is refused without deleting data or rewriting the installation ledger. SMTP and project administration are up to the installer; sign-in needs custom SMTP because the client signs in with an emailed code.

## Foundation, releases and permissions

- `supabase/migrations/20261021000000_foundation.sql` is the foundation: RLS, Auth triggers, Realtime authorization, Storage policies and the maintenance jobs, as they stood after the first public release. It is for new projects only. An installation that completed that release is moved onto it by setup, without changing its schema or data.
- Every later `supabase/migrations/<version>_<name>.sql` is a release, installed in order and recorded in `gugu_install.releases`. Published files are never edited, except the reviewed rewrites listed with their old and new digests in `scripts/foundation.mjs`; other changes ship as new files.
- New API functions are closed to clients by default and granted explicitly in the release that adds them.
- Replacing a function (`CREATE OR REPLACE`, including a patch that executes an edited `pg_get_functiondef`) fires the event trigger `gg_revoke_public_execute_on_functions`, which revokes EXECUTE from `PUBLIC`, `anon` and `authenticated`. A release or rollback that replaces a function those roles call must record its grants first (`aclexplode(proacl)`) and give them back after, as `20261219130000_attachment_reply_inherits_recipients.sql` does. Grants to `service_role` are not touched.
- Rollback scripts (`ops/rollback-*.sql`) must not make sign-ins or sign-ups queue. On Supabase, `DROP TRIGGER` and any policy statement, on any table, lock every `auth`, `storage` and `realtime` table on Supautils' lists until the transaction ends, and can deadlock with a sign-up in progress. `tests/unit/scripts/rollbackSignInLocks.test.ts` refuses a new script that does not follow this:
  - Do not write `DROP TRIGGER`. When the function goes too, write `DROP FUNCTION … CASCADE`, after checking in `pg_depend` that it takes nothing else with it. When other triggers use the function, replace the trigger in place with `CREATE OR REPLACE TRIGGER`.
  - `DROP FUNCTION … CASCADE` also takes a policy that calls the function, and locks only the table of that policy.
  - Put a policy statement that cannot be avoided at the end, the first one inside a loop that waits briefly, lets go and tries again. `ops/rollback-account-session-check.sql` has such a loop.
  - A new foreign key to `auth.users` stops sign-ups: take `auth.users` and the other tables the script locks at its start, together, in the same kind of loop.
- Before or after login, call `public.capabilities()` to get the latest installed community migration timestamp and the enabled features, e.g. `{"release":"20261215190000","capabilities":[]}`. The list is what `hooks.capabilities()` names, followed by the rows of `gugu_install.capabilities` it did not name. The hook is only for names you add on your own server. Installers and extensions declare rows and leave it alone. Feature names control visibility only. The database still checks each operation.
- An installation can add its own rules without editing community releases, through [extension hooks](extension-surface.json) in the private `hooks` schema. The defaults apply the community rules; none depends on a plan or payment. Extensions can replace bodies while preserving signatures, attributes and privileges. Community migrations add functions with `CREATE FUNCTION` only. For an incompatible contract, add a new name such as `_v2` and keep the old one.
- `identity.machine_limits_for(uuid)` calls `hooks.machine_limits(uuid)`, which reads installation-level settings by default. Device ownership, group membership, message and file permissions are all enforced by the database.
- `hooks.storage_object_is_referenced(text, text)` protects retained objects during account erasure and byte collection. Its default returns false, so nothing is retained beyond the community rules. Internal call and read-position views are unavailable to API roles.

Topics share the files and App data of their source chat; see [topic resource containers](docs/topic-resources.md).

Bots can wait for messages (`getUpdates` with a timeout); see [bots waiting for messages](docs/bot-updates-waiting.md) for how
many that holds for and the order to deploy it in.

An agent platform that cannot take a bot key can use the bot as an MCP connector instead; see
[the Bot API as a connector](docs/bot-connector.md).

A concurrent index or the validation of a large constraint is its own release, run outside a transaction; see
[releases that run outside a transaction](docs/concurrent-index-releases.md).

A release that writes a table and then alters it must not leave commit-time trigger events queued on it; see
[releases and commit-time triggers](docs/deferred-trigger-releases.md).

## File service

Attachment upload, commit and signed download use your own Supabase Storage.

Both setup commands initialize a new installation with a 25 MiB file limit, 1 GiB of storage and 4 GiB of monthly downloads. Rerunning preserves operator values. For inventory checks and custom limits, see [file transfer budgets and operations](docs/file-transfer-budgets.md). Upload requests must supply their declared size, actor and group scope. Missing configuration refuses issuance, and short bearer URLs are not a hard total-byte cap.

On Linux, `setup:linux` builds and starts `gugu-files` for collaborative editing. Run only that instance. For Supabase Cloud, [deploy the document service separately](docs/files-service.md) if you need editing. Clients with read-only support can open Markdown without this service.

## Local verification

For China's AI-generated content labelling rules, an installation can declare `ai_content_label`; see [AI content labels](docs/ai-content-label.md) (in Chinese).

Mobile push notifications are not part of this backend: push is sent with the Apple and Google credentials of
whoever published the app, so your server cannot push to the released apps. An installation with its own app
build offers push by declaring the `mobile_push` capability and running its own delivery service. Clients register a phone only where it is declared.

For a self-managed Kong gateway, the versioned [gateway policies](deploy/kong/README.md)
define REST preflight caching, Storage range-response header exposure, and the
admin routes that only the service-role key may use.

On a development machine with Docker:

```sh
pnpm test:db:start
export GUGU_INSTALL_TEST_DATABASE_URL='postgresql://postgres:postgres@127.0.0.1:54322/postgres?sslmode=disable'
export GUGU_INTEGRATION_DATABASE_URL="$GUGU_INSTALL_TEST_DATABASE_URL"
pnpm test:installation
pnpm test
pnpm test:integration
pnpm test:db:stop
```

`GUGU_TEST_DB_PORT` selects a free port. The script manages only the test project tagged for this checkout and binds the database to loopback; `stop` deletes this disposable database's volume. Installation tests require an empty database.

The client repository's `supabase-contract` test project connects to this test database to verify the client–backend contract.

Users delete their own account from the client through the `account-deletion` function (see [self-service account deletion](docs/self-account-deletion.md)); an administrator can also delete an account in Supabase Auth. The database lifecycle trigger clears the account’s registered devices and owned local Agents.
