# Self-hosting Gugu on Supabase Cloud

For a Linux server running the Supabase Docker bundle, follow [the Linux installation guide](self-hosting-linux.md).

This guide takes you from nothing to a working Gugu: the community backend on your own Supabase Cloud project, the desktop client built from source and connected to it. It was written from a full run on a new **free-plan** project. Plan limits and troubleshooting are in [self-hosting-free-plan.md](self-hosting-free-plan.md).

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
- Git, and on macOS the Xcode command line tools (native modules are rebuilt for Electron).
- `curl`, which the client's first start uses to download its bundled tools. Minimal Linux images often lack it.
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
git clone https://github.com/GUYI-AI/gugu.git
cd gugu-backend
pnpm install --frozen-lockfile
export SUPABASE_PROJECT_REF=<ref>
export SUPABASE_ACCESS_TOKEN="$(cat /path/to/token-file)"
pnpm run setup --client-dir ../gugu
```

Use `pnpm run setup`: plain `pnpm setup` is pnpm's own built-in command and fails with `Unknown option: 'client-dir'`.

Setup installs the database foundation and every release, exposes the `identity`, `chat` and `moments` API schemas, and deploys the `server-login`, `attachments`, `group-webhook`, `bot-api`, `account-deletion`, `face` and `server-info` functions. It also schedules attachment clean-up and sets sign-in codes to 6 digits. With SMTP configured, it adds the code to the sign-in and sign-up email templates. Finally it writes `../gugu/.envs/local.env` with the project URL and the public anon key, with the relay turned off and no website on a new checkout (`GUGU_SITE_ORIGIN=`). This keeps share links, legal pages and Google sign-in from pointing at the official site. Rerunning setup keeps your existing website, relay and server package site settings. The client hides official hosting and models because `public.capabilities()` does not offer them.

**Incoming webhooks.** If a group webhook previously returned HTTP 404, rerun setup to deploy the receiver. Existing links keep working. Send a JSON body such as `{"text":"Build complete"}` by POST to the URL copied from the group. Use the `/slack` suffix for Slack-compatible payloads. The URL itself authorizes delivery, so keep it out of logs and rotate it if disclosed.

**Attachment size.** The starter [transfer limits](file-transfer-budgets.md#deployment-settings) cap individual uploads at 25 MiB to match the two private buckets. The `attachments` function hashes every uploaded file inside its Edge worker, and Supabase Edge Functions allow 2 seconds of CPU per request. On a CPU without SHA extensions, SHA-256 alone takes 1.1–1.5 s of CPU per 200 MiB, and reading the stream adds to it, so 100 MiB sits at the limit: the same 100 MiB commit sometimes finishes and sometimes is stopped by the CPU limit, and 200 MiB is always stopped. Supabase Cloud hardware may differ, so keep the `attachments` bucket's file size limit and `file_max_bytes` at or below 50 MiB. Larger files upload and then fail to send.

Setup prints one line per release (`[position/total] <version>`) and sends them in groups; a new project takes several minutes. If a release fails, the error names it and quotes the database's own message. The releases before it stay installed, and rerunning setup continues from there. A `NOTE: auth.audit_log_entries has no time index` line is expected on Supabase Cloud: the 180-day sign-in log cleanup then scans the table, which is fine while the log is small; only the table owner can add the index, so ask Supabase support to run `ops/auth-audit-retention-index.sql` if cleanup failures show up in `cron.job_run_details` (job `auth-audit-retention`).

Expected output ends with `Database and functions configured.`, followed by the server address to enter in the Gugu client and the public key, which only people building their own client need. Setup never prints the service-role key. A `WARNING: sign-in emails do not contain the 6-digit code yet` line means SMTP is missing: configure it and run setup again. Re-running preserves the release ledger. If you installed the original Auth audit cleanup, it still requires its time index. Setup stops if that index is missing. Have the platform owner restore it with `ops/auth-audit-retention-index.sql`. An invalid, unready or incorrectly defined index blocks setup on all versions. See [Auth audit retention](auth-audit-retention.md) before taking any recovery action.

## Phone number sign-in (optional)

The installer sets up email sign-in only. To let people sign in with a phone number as well:

1. In Supabase Auth, turn the phone provider on and configure an SMS provider (or a Send SMS hook). Keep phone confirmation on. On a Linux Docker installation, set `ENABLE_PHONE_SIGNUP=true` in the stack's `.env` and set the `GOTRUE_SMS_*` provider or `GOTRUE_HOOK_SEND_SMS_*` hook variables of the `auth` service in its `docker-compose.yml`, then rerun setup. Setup always requires the text message code, so `ENABLE_PHONE_AUTOCONFIRM` has no effect.
2. Set the function secret `SERVER_LOGIN_PHONE_COUNTRY_CODE` to the country code, without `+`, that a number typed without one gets (for example `86`): `supabase secrets set SERVER_LOGIN_PHONE_COUNTRY_CODE=86`. The machine sign-in page then takes a phone number or an email. Unset, it takes email only. On a Linux Docker installation, `supabase secrets set` does not apply: add `SERVER_LOGIN_PHONE_COUNTRY_CODE: "86"` under `environment` of the `functions` service in the stack's `docker-compose.yml`, then rerun setup.

Auth stores a phone account with no email. The machine sign-in flow needs one to mint a session, so the first time such an account signs a machine in, `server-login` gives it a placeholder `u-<random>@machine.gugu.invalid`. It receives no mail and clients should not show it as the person's email.

## 5. Run the client from source

```sh
cd ../gugu
pnpm install --frozen-lockfile
pnpm rebuild:native            # once after each install: native modules for Electron
GUGU_DB_TARGET=local bash scripts/dev/dev-app.sh
```

`dev-app.sh` starts an isolated instance (its own `GUGU_HOME` and user-data directory) and prints their paths and the log file. `GUGU_DB_TARGET=local` selects `.envs/local.env`. `bash scripts/dev/dev-app.sh --web` serves a browser build instead, which is handy for a second test user.

## 6. First run checklist

1. Enter your email, then the 6-digit code from the email (one request per address per 60 seconds).
2. On the home screen, pick Claude Code (or another installed CLI) under the message box, choose a folder, and send a message. The CLI uses your own login on this machine.
3. Sign in a second user, add each other by Gugu number under **Contacts**, create a group, and exchange messages and a file. Requests, contacts and messages should appear without reloading.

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

Pull both repositories, then run `pnpm run setup --client-dir ../gugu` again. It applies new release files in order and redeploys the functions; published releases are never edited. If setup says the installation stopped before it completed the first public release, that project never finished installing: create a new, empty project and run setup there.

## Optional remote-tunnel relay

A remote-tunnel machine can exchange chat messages without a relay. To open its terminal, browser or forwarded ports, run your own `frps` and export `GUGU_RELAY_URL` when building both the desktop app and its server package. Use the same relay for clients of one backend. See the [client setup guide](https://github.com/GUYI-AI/gugu/blob/dev/docs/guides/self-hosting.md) for the URL formats. Keep administrative credentials out of the build.
