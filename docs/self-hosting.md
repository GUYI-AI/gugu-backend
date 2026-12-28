# Self-host Gugu on Supabase Cloud

English | [简体中文](self-hosting.zh-CN.md) · Running your own Linux server with Docker instead? See [the Linux guide](self-hosting-linux.md).

Run your own Gugu: chat where people and AI agents work together, with accounts, messages and files stored in **your** Supabase project. You keep using the released Gugu app; there is nothing to build.

![A group chat with an attachment on a self-hosted Gugu server](images/self-hosting/en-chat.png)

*A group chat on a server set up with this guide. Screenshots show Gugu 0.3.34, December 2026.*

## At a glance

| | |
| --- | --- |
| **You get** | Email sign-in, contacts, direct and group chats, AI agents in groups, attachments, desktop and phone clients |
| **You need** | A computer with Git and Node 24 (only to install), a free [Supabase](https://supabase.com) account, and an SMTP email service |
| **It takes** | 5 steps. In our walk-through it took about 20 minutes from creating the Supabase project to the first sign-in; `pnpm run setup` itself ran for 81 seconds. Getting an email service is extra |
| **It costs** | Supabase's free plan is enough to start ([limits](self-hosting-free-plan.md)). AI models run through your own agent CLI account or API key |

## How it fits together

```mermaid
flowchart TB
  subgraph you["Each person's computer"]
    direction LR
    app["Gugu app<br/>(released build)"] -->|runs| cli["Agent CLI<br/>Claude Code, Codex, …<br/>(installed on first use)"]
  end
  phone["Gugu on a phone"]
  subgraph sb["Your Supabase Cloud project"]
    direction LR
    auth["Auth<br/>sign-in codes"] ~~~ db[("Postgres<br/>accounts, chats,<br/>permissions")] ~~~ rt["Realtime<br/>live updates"] ~~~ st[("Storage<br/>attachments")] ~~~ fn["Edge Functions"]
  end
  you -->|HTTPS| sb
  phone -->|HTTPS| sb
  you --> model["Model provider<br/>(your account or key)"]
  sb -->|sign-in codes| mail["Your email service<br/>(SMTP)"]
```

Messages and files go to your project. Agents run on your own computer and talk to the model provider you signed them in to.

## Install

```mermaid
flowchart TD
  a["1. Create a Supabase project"] --> b["2. Create an access token"]
  b --> c["3. Connect your email service (SMTP)"]
  c --> d["4. Run pnpm run setup"]
  d --> e["5. Connect the Gugu app and sign in"]
```

Steps 1–3 are done in the Supabase dashboard, step 4 in a terminal, step 5 in the app.

### 1. Create a Supabase project

In the [dashboard](https://supabase.com/dashboard) choose **New project**. Name it, set a database password and save it somewhere safe (setup does not ask for it), pick the **Region** closest to your users, leave the other fields as they are and choose **Create new project**. It is ready within a minute. Use a brand-new, empty project: setup refuses a database that already holds other data.

<img src="images/self-hosting/new-project.png" width="420" alt="The Supabase form for a new project">

Note the **project ref**: the `<ref>` in `https://<ref>.supabase.co`.

### 2. Create an access token

Setup talks to the Supabase Management API, so it needs a personal access token. Being signed in to the dashboard is not enough.

1. Open [Account → Access Tokens](https://supabase.com/dashboard/account/tokens) → **Generate new token**.
2. **Resource access**: **Project**, then your organization and **only the Gugu project**. **Permissions**: choose the **Full access** preset, because setup writes SQL, deploys functions, sets secrets and reads API keys; then set all three entries under **Account and organization** to **No access** (the preset now reads *Custom*). The default expiry of 7 days is fine; setup only runs while you install or upgrade.

   <img src="images/self-hosting/token-scope.png" width="520" alt="A token limited to one project">

   <img src="images/self-hosting/token-account.png" width="520" alt="Account and organization entries set to No access">

3. Keep the token in a file only you can read (mode `0600`) or in your shell. Never commit it or paste it into a chat. Delete it when you are done.

### 3. Connect your email service

Gugu signs people in with a 6-digit code sent by email, so the project needs your own SMTP service. Supabase's built-in sender only mails members of your Supabase organization, 2 emails per hour, and its templates carry no code.

In the dashboard open **Authentication → Emails → SMTP Settings**, turn on **Enable custom SMTP**, fill in your provider's host, port, username, password and sender address, and save. Supabase then allows 30 sign-in emails per hour; raise that under **Authentication → Rate Limits** if you need more. Provider-by-provider settings are in [self-hosting-smtp.md](self-hosting-smtp.md).

<img src="images/self-hosting/smtp.png" width="620" alt="Custom SMTP settings filled in with example values">

### 4. Run setup

```sh
git clone https://github.com/GUYI-AI/gugu-backend.git
cd gugu-backend
corepack enable            # once: gives you the pnpm version this repository pins
pnpm install --frozen-lockfile
export SUPABASE_PROJECT_REF=<ref>
export SUPABASE_ACCESS_TOKEN="$(cat /path/to/token-file)"
pnpm run setup
```

The commands are for a macOS or Linux terminal. Write `pnpm run setup`: plain `pnpm setup` is a pnpm command of its own.

Setup prints one line per database release, then deploys the functions. It ends with `Database and functions configured.` followed by your **server address**, which is what you type into the app.

```text
Foundation installed and verified.
[1/78] 20261219130000_attachment_reply_inherits_recipients
[2/78] 20261219140000_comment_default_recipients
…
[78/78] 20261226183400_removed_agent_names_free
78 releases applied.
NOTE: auth.audit_log_entries has no time index, …
Database and functions configured.

Enter this server address in the Gugu client: https://your-project-ref.supabase.co
Public key, only for building your own client: eyJ…
```

This is from our walk-through, where cloning and installing took 7 seconds and setup 81 seconds. The number of releases grows over time.

If you see `WARNING: sign-in emails do not contain the 6-digit code yet`, SMTP is not configured: finish step 3 and run setup again. If setup stops with an error, fix the cause and run it again; what was installed stays.

### 5. Connect the Gugu app

Everyone who uses your server does this once.

1. Install Gugu from the [download page](https://gugu.nextmind.space/en/#downloads).
2. On the sign-in screen choose **Connect to your own Gugu**, enter the server address that setup printed (`https://<ref>.supabase.co`) and press **Connect**. The app restarts and shows your server's address above the email field.
3. Enter your email, then the 6-digit code from the message. You can ask for one code per address every 60 seconds.

| Enter the server address | Then sign in with your email |
| --- | --- |
| ![The Connect to your own Gugu screen](images/self-hosting/en-connect.png) | ![The sign-in screen showing your server](images/self-hosting/en-sign-in.png) |

Phones connect the same way.

## Your first five minutes

1. **Add each other.** Choose **+** next to search → **Add contact**, search by email or Gugu ID and send the request. The other person opens their avatar menu → **Contacts** → **New requests** → **Accept**.
2. **Start a group.** **+** → **New group chat** and pick your contacts; they accept the invitation in the same **New requests** list. Messages and attachments arrive live.
3. **Start an agent.** In **Settings → Models**, **Sign in** to your ChatGPT, Claude or Gemini account, or **Add model** with an API key. Then **Create agent**, choose a folder on this computer, type a task and send. If the agent CLI is not installed yet, Gugu installs it when you send.

![The new agent screen](images/self-hosting/en-agent.png)

## Before you invite others

A new project lets **anyone who knows your server address** create an account: entering an email is enough, and their use counts against your storage and email quota. If it should not be open, pick one of these.

### Close sign-up and add people yourself

1. In the dashboard open **Authentication → Sign In / Providers**, turn off **Allow new users to sign up** and save.
2. For each person, open **Authentication → Users → Add user → Create new user**. Enter their email and a long random password (Gugu signs in by email code and never asks for it), and keep **Auto confirm user?** checked.
3. The person enters that email in Gugu and receives the 6-digit code.

Anyone you have not added gets no code; Gugu says *This server is not accepting new accounts. Ask its administrator to add your email.* Use **Create new user**, not **Send invitation**: with sign-up closed, an invited person who has not opened the invitation cannot get a code.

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

Gugu shows your message to anyone who is turned away. The hook runs only when an account is about to be created by signing up: existing accounts keep working, and users you add in the dashboard are not checked.

## Upgrading

Pull this repository, run `pnpm install --frozen-lockfile`, then `pnpm run setup` again. It applies new database releases in order and redeploys the functions; published releases are never edited. In our walk-through an upgrade with two new releases took 39 seconds and kept the chats. If setup says it does not recognise the starting point of the database, nothing was changed: use the source of the version it was installed with, or a newer one.

## What is not included

Official cloud computers, official models and the model gateway, plans and payments, the managed relay for remote terminals, browsers and ports ([run your own](#optional-remote-tunnel-relay)), collaborative file editing unless you also run `services/files` ([files-service.md](files-service.md)), push notifications on iPhone, and Google sign-in. The app asks your server what it offers (`public.capabilities()`) and leaves the official services out.

## Reference

### What setup does

It installs the database foundation and every release, exposes the `identity`, `chat` and `moments` API schemas, and deploys the `server-login`, `attachments`, `group-webhook`, `bot-api`, `account-deletion`, `face` and `server-info` functions. It also schedules attachment clean-up and sets sign-in codes to 6 digits. With SMTP configured, it adds the code to the sign-in and sign-up email templates. It never prints the service-role key; the public key it prints is only for people building their own client. Running it again keeps the release ledger.

Releases are sent in groups, one line each (`[position/total] <version>`). If one fails, the error names it and quotes the database's own message; the releases before it stay installed, and rerunning continues from there.

A `NOTE: auth.audit_log_entries has no time index` line is expected on Supabase Cloud: the 180-day sign-in log cleanup then scans the table, which is fine while the log is small. Only the table owner can add the index, so ask Supabase support to run `ops/auth-audit-retention-index.sql` if cleanup failures show up in `cron.job_run_details` (job `auth-audit-retention`). If you installed the original Auth audit cleanup, it still requires its time index; setup stops if that index is missing, invalid or wrongly defined. See [Auth audit retention](auth-audit-retention.md) before taking any recovery action.

### Attachment size

The starter [transfer limits](file-transfer-budgets.md#deployment-settings) cap each upload at 25 MiB, matching the two private buckets. The `attachments` function hashes every uploaded file inside its Edge worker, and Supabase Edge Functions allow 2 seconds of CPU per request. On a CPU without SHA extensions, SHA-256 alone takes 1.1–1.5 s of CPU per 200 MiB and reading the stream adds to it, so 100 MiB sits at the limit: the same 100 MiB commit sometimes finishes and sometimes is stopped, and 200 MiB is always stopped. Supabase Cloud hardware may differ, so keep the `attachments` bucket's file size limit and `file_max_bytes` at or below 50 MiB. Larger files upload and then fail to send.

### Incoming webhooks

If a group webhook returned HTTP 404 on an older install, rerun setup to deploy the receiver; existing links keep working. Send a JSON body such as `{"text":"Build complete"}` by POST to the URL copied from the group. Use the `/slack` suffix for Slack-compatible payloads. The URL itself authorizes delivery, so keep it out of logs and rotate it if disclosed.

### For developers: run the client from source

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

### Optional remote-tunnel relay

A remote-tunnel machine can exchange chat messages without a relay. To open its terminal, browser or forwarded ports, run your own `frps` and export `GUGU_RELAY_URL` when building both the desktop app and its server package. Use the same relay for clients of one backend. See the [client setup guide](https://github.com/GUYI-AI/gugu/blob/dev/docs/guides/self-hosting.md) for the URL formats. Keep administrative credentials out of the build.

## Trouble?

See [free plan limits and troubleshooting](self-hosting-free-plan.md#troubleshooting).
