# Self-hosting Gugu on Supabase Cloud

For a Linux server running the Supabase Docker bundle, follow [the Linux installation guide](self-hosting-linux.md).

This guide takes you from nothing to a working Gugu: the community backend on your own Supabase Cloud project, and the released Gugu app connected to it. It was written from a full run on a new **free-plan** project. Plan limits and troubleshooting are in [self-hosting-free-plan.md](self-hosting-free-plan.md).

## What you get

| Included | Not included |
| --- | --- |
| Email sign-in, profiles, contacts and friend requests | Official cloud hosting (cloud computers) |
| Direct and group chat, agents in groups, real-time updates | Official models and model gateway |
| Attachments on your own Supabase Storage | Plans, payments and memberships |
| Local agent sessions using your own Claude / Codex / other CLI login | A managed relay for remote terminals, browsers and ports. You can [run your own relay](#optional-remote-tunnel-relay). |
| Device registration and permissions enforced by the database | Collaborative file editing, unless you also run `services/files` ([files-service.md](files-service.md)) |

Models run through the agent CLIs on your machine with your own account or API key.

## Prerequisites

- Node 24 and pnpm 10.28.2 (check `node -v`; a system Node 22/23 will not do).
- Git, to fetch this repository.
- A Supabase account. A brand-new, empty project dedicated to Gugu (Postgres 17). Do not reuse a project that has other data.
- An SMTP provider for sign-in email ([self-hosting-smtp.md](self-hosting-smtp.md)). Without it nobody can sign in.

## 1. Create the Supabase project

In the [dashboard](https://supabase.com/dashboard) create a project in the region closest to your users. Save the database password somewhere safe; Gugu's setup does not need it. Note the **project ref**: the `<ref>` in `https://<ref>.supabase.co`.

## 2. Create an access token

Setup talks to the Supabase Management API and CLI, so it needs a personal access token. Signing in to the dashboard is not enough.

1. Open [Account → Access Tokens](https://supabase.com/dashboard/account/tokens) → **Generate new token**.
2. Scope: **Project**, pick your organization and **only the Gugu project**. Check the project list: the form may pre-select another project. Permissions: **Full access** (setup writes SQL, deploys functions, sets secrets and reads API keys). Then open **Account and organization** and set its three entries to **No access**; setup does not need them. Short expiry is fine, as setup only runs while you install or upgrade.
3. Keep the token in a local file with mode `0600` or in your shell only. Never commit it or paste it into chat. Delete it when you are done.

## 3. Configure SMTP

The client signs in with a 6-digit code sent by email, so you need your own SMTP service. Supabase's built-in sender only delivers to members of your Supabase organization, at 2 emails per hour, and its templates carry no code.

Follow [self-hosting-smtp.md](self-hosting-smtp.md): pick a provider (guides for Resend, Brevo, AWS SES and others), enable custom SMTP under **Authentication → Emails → SMTP Settings**, and raise the email rate limit.

You can also run setup first and add SMTP later, but sign-in will not work until you re-run setup after configuring SMTP.

## 4. Install the backend

```sh
git clone https://github.com/GUYI-AI/gugu-backend.git
cd gugu-backend
pnpm install --frozen-lockfile
export SUPABASE_PROJECT_REF=<ref>
export SUPABASE_ACCESS_TOKEN="$(cat /path/to/token-file)"
pnpm run setup
```

Use `pnpm run setup`: plain `pnpm setup` is pnpm's own built-in command.

Setup installs the database foundation and every release, exposes the `identity`, `chat` and `moments` API schemas, and deploys the `server-login`, `attachments`, `group-webhook`, `bot-api`, `account-deletion`, `face` and `server-info` functions. It also schedules attachment clean-up and sets sign-in codes to 6 digits. With SMTP configured, it adds the code to the sign-in and sign-up email templates. The client hides official hosting and models because `public.capabilities()` does not offer them.

**Incoming webhooks.** If a group webhook previously returned HTTP 404, rerun setup to deploy the receiver. Existing links keep working. Send a JSON body such as `{"text":"Build complete"}` by POST to the URL copied from the group. Use the `/slack` suffix for Slack-compatible payloads. The URL itself authorizes delivery, so keep it out of logs and rotate it if disclosed.

**Attachment size.** The starter [transfer limits](file-transfer-budgets.md#deployment-settings) cap individual uploads at 25 MiB to match the two private buckets. The `attachments` function hashes every uploaded file inside its Edge worker, and Supabase Edge Functions allow 2 seconds of CPU per request. On a CPU without SHA extensions, SHA-256 alone takes 1.1–1.5 s of CPU per 200 MiB, and reading the stream adds to it, so 100 MiB sits at the limit: the same 100 MiB commit sometimes finishes and sometimes is stopped by the CPU limit, and 200 MiB is always stopped. Supabase Cloud hardware may differ, so keep the `attachments` bucket's file size limit and `file_max_bytes` at or below 50 MiB. Larger files upload and then fail to send.

Setup prints one line per release (`[position/total] <version>`) and sends them in groups; a new project takes about two minutes. If a release fails, the error names it and quotes the database's own message. The releases before it stay installed, and rerunning setup continues from there. A `NOTE: auth.audit_log_entries has no time index` line is expected on Supabase Cloud: the 180-day sign-in log cleanup then scans the table, which is fine while the log is small; only the table owner can add the index, so ask Supabase support to run `ops/auth-audit-retention-index.sql` if cleanup failures show up in `cron.job_run_details` (job `auth-audit-retention`).

Expected output ends with `Database and functions configured.`, followed by the server address to enter in the Gugu client and the public key, which only people building their own client need. Setup never prints the service-role key. A `WARNING: sign-in emails do not contain the 6-digit code yet` line means SMTP is missing: configure it and run setup again. Re-running preserves the release ledger. If you installed the original Auth audit cleanup, it still requires its time index. Setup stops if that index is missing. Have the platform owner restore it with `ops/auth-audit-retention-index.sql`. An invalid, unready or incorrectly defined index blocks setup on all versions. See [Auth audit retention](auth-audit-retention.md) before taking any recovery action.

## 5. Connect the Gugu app

Everyone who uses your server does this once. There is nothing to build.

1. Install Gugu from the [download page](https://gugu.nextmind.space/en/#downloads).
2. On the sign-in screen choose **Connect to your own Gugu** and enter the server address that setup printed, `https://<ref>.supabase.co`. The app restarts itself and shows your server's address above the email field.
3. Sign in with an emailed code.

Phones connect the same way. They need an HTTPS address, which a Supabase Cloud project already has.

## 6. First run checklist

1. Enter your email, then the 6-digit code from the email (one request per address per 60 seconds).
2. On the home screen, pick Claude Code (or another installed CLI) under the message box, choose a folder, and send a message. The CLI uses your own login on this machine.
3. Sign in a second user, then use **+ → Add contact** next to **Create agent** and enter the other person's Gugu ID or email. They accept it under **Contacts → New requests**, in the menu that opens from your avatar. Create a group with **+ → New group chat**; the invitation is accepted in the same place. Exchange messages and a file. Requests, contacts and messages should appear without reloading.

## Who can sign up

A new project lets anyone who knows your server address create an account: entering an email in Gugu is enough. Those accounts use your storage and your email quota. Setup does not change this. Choose one of the two below if it should not be open.

### Close sign-up and add people yourself

1. In the dashboard open **Authentication → Sign In / Providers**, turn off **Allow new users to sign up** and save.
2. For each person, open **Authentication → Users → Add user → Create new user**. Enter their email and a long random password (Gugu signs in by email code and never asks for it), and keep **Auto confirm user?** checked.
3. The person enters that email in Gugu and receives the 6-digit code.

Anyone you have not added gets `Signups not allowed for this instance` instead of a code.

Use **Create new user**, not **Send invitation**. With sign-up closed, an invited person who has not opened the invitation cannot get a code, and an unconfirmed user cannot either.

### Allow only some email addresses

Leave sign-up on and reject everyone else with a [Before User Created hook](https://supabase.com/docs/guides/auth/auth-hooks/before-user-created-hook).

1. Run this in the dashboard's **SQL Editor**, with your own domain:

   ```sql
   create or replace function public.hook_allow_signup(event jsonb) returns jsonb language plpgsql as $$
   begin
     if split_part(lower(event->'user'->>'email'), '@', 2) in ('example.com') then
       return '{}'::jsonb;
     end if;
     return jsonb_build_object('error', jsonb_build_object(
       'http_code', 403, 'message', 'This server only accepts company email addresses.'));
   end $$;

   grant execute on function public.hook_allow_signup(jsonb) to supabase_auth_admin;
   revoke execute on function public.hook_allow_signup(jsonb) from authenticated, anon, public;
   ```

   To list single addresses instead, make the condition `lower(event->'user'->>'email') in ('ann@example.org', 'bo@example.net')`.

2. Open **Authentication → Hooks**, add a **Before User Created hook**, choose **Postgres**, schema `public`, function `hook_allow_signup`, and create it.

Gugu shows your message to anyone who is turned away. The hook runs only when an account is about to be created by signing up: accounts that already exist keep working, and users you add in the dashboard are not checked.

## Upgrading

Pull this repository, run `pnpm install --frozen-lockfile`, then `pnpm run setup` again. It applies new release files in order and redeploys the functions; published releases are never edited. If setup says it does not recognise the starting point of the database, nothing was changed: use the source of the version it was installed with, or a newer one.

## For developers: run the client from source

You need this only to change the client. It also takes the Xcode command line tools on macOS (native modules are rebuilt for Electron) and `curl`, which the client's first start uses to download its bundled tools.

Clone the client next to this repository and let setup write its connection file:

```sh
git clone https://github.com/GUYI-AI/gugu.git ../gugu
pnpm run setup --client-dir ../gugu
cd ../gugu
pnpm install --frozen-lockfile
pnpm rebuild:native            # once after each install: native modules for Electron
GUGU_DB_TARGET=local bash scripts/dev/dev-app.sh
```

With `--client-dir`, setup writes `../gugu/.envs/local.env` with the project URL and the public anon key, with the relay turned off and no website on a new checkout (`GUGU_SITE_ORIGIN=`). This keeps share links, legal pages and Google sign-in from pointing at the official site. Rerunning setup keeps your existing website, relay and server package site settings.

`dev-app.sh` starts an isolated instance (its own `GUGU_HOME` and user-data directory) and prints their paths and the log file. `GUGU_DB_TARGET=local` selects `.envs/local.env`. `bash scripts/dev/dev-app.sh --web` serves a browser build instead, which is handy for a second test user.

## Optional remote-tunnel relay

A remote-tunnel machine can exchange chat messages without a relay. To open its terminal, browser or forwarded ports, run your own `frps` and export `GUGU_RELAY_URL` when building both the desktop app and its server package. Use the same relay for clients of one backend. See the [client setup guide](https://github.com/GUYI-AI/gugu/blob/dev/docs/guides/self-hosting.md) for the URL formats. Keep administrative credentials out of the build.
