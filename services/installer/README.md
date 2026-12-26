# Installer page

A web page that installs Gugu on a person's own Supabase. They approve on Supabase, name a project and give the settings of an email service; the page creates the project, runs the same installation as `pnpm run setup`, checks it and ends its own access.

## Run it

It needs the whole repository, because it runs `scripts/setup-cloud.mjs` and the Supabase CLI from the root packages.

```sh
pnpm install --frozen-lockfile
INSTALLER_ORIGIN=https://deploy.example.com \
SUPABASE_OAUTH_CLIENT_ID=... \
SUPABASE_OAUTH_CLIENT_SECRET_FILE=/path/only/the/service/can/read \
node services/installer/src/main.mjs
```

- It listens on `127.0.0.1:8787` (`PORT` changes the port). Put a reverse proxy with HTTPS on the same machine in front of it; the proxy must append the visitor's address to `X-Forwarded-For`.
- Register the OAuth app with the callback `<INSTALLER_ORIGIN>/oauth/callback`. The installer uses these scopes: Organizations read; Database and Edge Functions write; Projects, Rest, Auth and Secrets read and write. An app that has more works too; the rest is not used. Leave "Let them choose" projects off: a project created after the approval would be out of reach.
- `SIGTERM` stops new starts, lets running installations finish and ends every approval still held. Allow it at least 15 minutes.

To see the page without Supabase, run `node tests/support/installer-demo.mjs` and open <http://localhost:8787>.

## What it keeps

Nothing on disk. An approval lives in this process's memory until the installation is done, for one hour without activity, or for two hours at most, also when an installation hangs; then it is revoked. It is never refreshed. The email key is dropped once it is in the person's project. The log has times, steps, status codes and a random session number, never an address, a project or an error's text.

After a restart the browser still knows its project number and the database knows which releases it has, so one more approval continues the same installation.

## Limits against abuse

This machine sends email for strangers. The text is fixed, only public mail servers on ports 465 and 587 are reached, and there are at most 5 emails per session and 5 per recipient a day. One address can start 10 times an hour, and 10 installations run at once.
