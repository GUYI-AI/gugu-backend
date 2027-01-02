# Run the community backend on Linux

Use a dedicated Linux host with the local Docker Engine, [Docker Compose with override support](https://docs.docker.com/reference/compose-file/merge/) (tested with v2.40.3), Git, OpenSSL, Node 24 and pnpm 10.28.2. Run the commands below from the Gugu backend checkout. The stack directory holds the database, files and secrets. Keep it outside both source checkouts and accessible only to its owner.

Already have a stack? Skip template preparation. See [Upgrade and verify](#upgrade-and-verify).

## First installation

Before you start: [choosing a server](https://gugu.nextmind.space/help/en/developers/deploy-server/) and [domain, certificate and ICP filing](https://gugu.nextmind.space/help/en/developers/deploy-domain/).

Check that the current user can reach the local Docker engine and that the tools above are available. Install the backend dependencies.

```sh
docker version
docker compose version
git --version
openssl version
node --version
pnpm --version
pnpm install --frozen-lockfile
```

Prepare the upstream [Supabase Docker bundle](https://supabase.com/docs/guides/self-hosting/docker) once. The commands use the same Postgres 17 release as our Linux installation check. The subshell sets permissions only while checking out public files. This matters when your normal umask is 077. Copying a private checkout with `cp -a` would leave the database unable to read its initialization scripts.

```sh
(
  set -eu
  umask 022
  GIT_TERMINAL_PROMPT=0 git clone --depth 1 --filter=blob:none --no-checkout \
    --branch self-hosted/v0.8.6 https://github.com/supabase/supabase.git ../supabase-source
  test "$(git -C ../supabase-source rev-parse HEAD)" = d65dacdb74d173f73839c98c09d74ddcc88a6502 || {
    echo 'Unexpected Supabase release. Check the upstream commit before continuing.' >&2
    exit 1
  }
  GIT_TERMINAL_PROMPT=0 git -C ../supabase-source restore --source=HEAD --worktree -- docker
  mkdir -m 700 ../gugu-stack
  cp -a ../supabase-source/docker/. ../gugu-stack/
  chmod 0700 ../gugu-stack
)
```

Stop if a step fails. Use new paths for this step. For offline preparation, copy the same release’s `docker/` contents including `.env.example` with the original permissions into a new directory. After copying, run `chmod 0700 ../gugu-stack` on the stack directory itself because `cp -a` also copies the source directory mode. Keep the individual public file modes intact. Docker still needs the images and the package registry.

Setup names each service pulling an image. `Completed pulls: 1/2` means one of the two pulls reported by Compose in the current startup step has finished. Setup updates the display every 15 seconds while waiting. Cached images that Compose skips do not count.

If Docker Hub is slow in mainland China, add a trusted mirror’s HTTPS URL to the `registry-mirrors` list in `/etc/docker/daemon.json` and [reload Docker](https://docs.docker.com/docker-hub/image-library/mirror/#configure-the-docker-daemon). The mirror covers Docker Hub only. The stack also needs access to `ghcr.io` and `public.ecr.aws`.

**Backend only** — no client checkout is required.

```sh
pnpm run setup:linux --stack-dir ../gugu-stack
```

**Backend and client configuration** — if the [Gugu client source](https://github.com/GUYI-AI/gugu) is checked out at `../gugu`, use this command instead. It writes public connection settings to `../gugu/.envs/local.env`. It does not build or start the client.

```sh
pnpm run setup:linux --stack-dir ../gugu-stack --client-dir ../gugu
```

The defaults are `127.0.0.1:8000` for the API and `127.0.0.1:8025` for the test inbox. To choose different free ports, append `--api-port 18000 --inbox-port 18025` on the first run. Later runs read the stack’s `.env`. The database gets a Docker-assigned loopback port. Studio, Meta and the connection pooler are disabled by default. An extension can turn Studio and the log services on behind a login of its own; the API address then no longer leads to Studio or the database admin API, and log entries are kept 7 days for the gateway and 30 for the other services, except sign-in logs, which are never deleted unless you set `KEEP_SOURCES`. Every service’s container log is limited to three files of 20 MB.

Setup generates private settings, runs the application migrations as `postgres` and checks the API. Only the separate [Auth audit index preparation](auth-audit-retention.md) uses the platform owner's script. To back it up, see [Back up](#back-up).

## Check the installation

Run `docker compose ps --all` in the stack directory. Setup reports the local API and where to receive a login code. Its last lines give the server address to enter in the Gugu client and the public key, which only people building their own client need. The test inbox can read **every sign-in code**. Keep it on a private, single-user machine. For a client on another machine, use a private tunnel to the same loopback port or configure [external access](#connect-from-other-devices).

Follow the [client setup instructions](https://github.com/GUYI-AI/gugu/blob/dev/docs/guides/self-hosting.md#start-the-client). Sign in using the six-digit code. Send text and a small file to another test user and verify the downloaded bytes. [Initial transfer limits](file-transfer-budgets.md#deployment-settings) apply immediately. A successful install verifies the local API. It does not send mail or verify external connections.

### Check sign-in without a desktop client

On an isolated test stack, use the backend checkout’s `@supabase/supabase-js` with the printed API URL and only the public `ANON_KEY` read locally from the stack configuration. See the login calls in the [installation test](../tests/ci/linux-install.mjs). Read the example only. Running the test requires a disposable stack and changes its data.

1. Request a code with [signInWithOtp](https://supabase.com/docs/reference/javascript/auth-signinwithotp) for a new test address. This creates a user.
2. Read the six-digit code for that address in the private test inbox. With external SMTP, check the actual mailbox instead.
3. Call [verifyOtp](https://supabase.com/docs/reference/javascript/auth-verifyotp) with the same email, the code and type `email`. Confirm the session with `auth.getUser()` and compare the returned user ID, then call `auth.signOut()`. Keep the code, keys and session out of logs. A local inbox check does not test external delivery.

## Phone sign-in

When setup generates `.env`, phone sign-in starts off. A `.env` prepared beforehand keeps the template's `ENABLE_PHONE_SIGNUP=true`. Either way, setup requires a text message code for a phone number.

### Check phone numbers accepted before the upgrade

Do this if your installation was set up before setup required the code. Numbers accepted until then were not checked, yet they show as confirmed, so the confirmation status does not tell them apart. They include numbers added to email accounts. Upgrading does not remove them, change passwords or end sessions.

List the accounts that have a number. Run the commands here in one shell, from the stack directory.

```sh
key=$(grep '^SERVICE_ROLE_KEY=' .env | cut -d= -f2-)
port=$(grep '^API_GW_HTTP_PORT=' .env | cut -d= -f2-)
docker compose exec -T db psql -U postgres -c "select id, phone, email, raw_app_meta_data->>'provider' as signed_up_with, created_at from auth.users where coalesce(phone, '') <> '' order by created_at"
```

For each account, confirm that the owner of the number is the person who set it up. Being able to receive its codes now is not enough. If you cannot confirm it:

- **Signed up with `phone`:** delete the account. This also removes its sign-ins and bots and cannot be undone, so back up first.

  ```sh
  curl -X DELETE "http://127.0.0.1:$port/auth/v1/admin/users/ACCOUNT_ID" -H "apikey: $key" -H "Authorization: Bearer $key"
  ```

- **Signed up with `email`:** remove the number and end the account's sessions.

  ```sh
  docker compose exec -T db psql -U postgres -v ON_ERROR_STOP=1 -v id=ACCOUNT_ID <<'SQL'
  begin;
  update auth.users set phone = null, phone_confirmed_at = null, phone_change = '', phone_change_token = '' where id = :'id';
  delete from auth.identities where user_id = :'id' and provider = 'phone';
  delete from auth.sessions where user_id = :'id';
  commit;
  SQL
  ```

If you keep an account and someone else may know its password, set a new one. This also ends its sessions, and the owner signs in again with a text message code, which needs an SMS provider.

```sh
curl -X PUT "http://127.0.0.1:$port/auth/v1/admin/users/ACCOUNT_ID" -H "apikey: $key" -H "Authorization: Bearer $key" -H 'Content-Type: application/json' -d "{\"password\":\"$(openssl rand -hex 24)\"}"
```

Bots and webhook links of a kept account keep working, so remove any its owner did not create. Once a sign-in ends, the data API and the file service refuse an access token issued for it; elsewhere such a token can work until it expires (`JWT_EXPIRY`, one hour by default).

## Interrupted setup

To look a problem up by its message, see [common installation errors](https://gugu.nextmind.space/help/en/developers/deploy-errors/).

Stuck for half a day, or nobody to look after the server? You can [apply for our official deployment service](https://gugu.nextmind.space/en/contact/?topic=deployment).

- **Port busy.** Before `.env` exists, pass a different port on the command line. After it exists, omit the port flags to keep its values. To change them, update `API_GW_HTTP_PORT`, `GUGU_INBOX_PORT` and the matching URLs there.
- **Service failed.** In the stack directory, check the named service with `docker compose ps --all`. Inspect its logs locally. Do not paste raw Docker output, keys or login codes. After correcting the error, rerun setup on the same directory.
- **The API answers 503 (`PGRST002`).** The Data API serves requests only once it has read its settings from the database, and tries again by itself, at most 32 seconds apart. If it does not come back, check the database first. The schemas it exposes are in the setting `pgrst.db_schemas` of the role `authenticator`. `PGRST_DB_SCHEMAS` in `docker-compose.gugu.yml` holds a name that is not a schema, on purpose. Do not put the list there. To expose a schema of your own, add it to `PGRST_DB_SCHEMAS` in `.env` and rerun setup. With an extension that brings its own list, do so after its first installation. To stop exposing it, remove it there and from the role's setting.
- **Missing or unreadable template.** Restore only the indicated public file and its mode from the matching release. Never recursively change permissions or copy the template over live data.
- **Key generation stopped.** Normal failure discards the staged settings. If setup reports `.gugu-init` or an original Compose backup, first confirm no installer is running. Keep existing `.env` and data in place. Move the private staging directory and any backup to a private location outside the stack. If publication failed before `.env` was created, restore the saved Compose file as `docker-compose.yml` before retrying. If `.env` exists, keep the matching Compose file and verify the pair before retrying. Never use a staged file as `.env`.
- **Missing `.env`.** Setup can generate keys only when `volumes/db/data` is absent or confirmed empty and no other installation markers are present. A partial restore or a directory the installer cannot inspect also stops initialization. Restore the original `.env` for an existing database. Keep its permissions and data intact. For a new installation use a separate stack directory.
- **"This source does not recognise the starting point of this database."** Nothing was changed. Leave the database as it is and use the source or package made for its version, or a newer one. If someone gave you the package, ask them.

## Template secrets

A first installation generates every secret. When you rerun setup, it stops if `.env` still has the template's value for a key below, names the keys and leaves the stack unchanged. The check runs only when setup runs. An installation you have not upgraded still has whatever values it had, so compare them with `.env.example` now.

Set each such key in the stack's `.env` to the output of its command. Keep these lengths: with a longer `REALTIME_DB_ENC_KEY`, for example, Realtime keeps restarting and setup fails.

| Key | Command |
|---|---|
| `S3_PROTOCOL_ACCESS_KEY_ID` | `openssl rand -hex 16` |
| `S3_PROTOCOL_ACCESS_KEY_SECRET` | `openssl rand -hex 32` |
| `DASHBOARD_PASSWORD` | `openssl rand -hex 16` |
| `SECRET_KEY_BASE` | `openssl rand -base64 48` |
| `REALTIME_DB_ENC_KEY` | `openssl rand -hex 8` |
| `VAULT_ENC_KEY` | `openssl rand -hex 16` |
| `PG_META_CRYPTO_KEY` | `openssl rand -base64 24` |

Then rerun setup, and:

- Give clients of the Storage S3 endpoint the new pair.
- If `.env` has no `REALTIME_DB_ENC_KEY`, or an empty one, Compose uses the template's value and setup does not notice. Set it as above.
- Setup does not recreate the `dashboard` and `pooler` services, so they keep the old values. If you run the dashboard, run `docker compose --profile dashboard up -d --no-deps --force-recreate studio meta` in the stack directory.
- If you run the pooler, or ran it before, it can no longer read what it stored under the old `VAULT_ENC_KEY`, and connections through it time out. In the stack directory, remove its stored tenant and recreate it. It stores the tenant again when it starts.

  ```sh
  tenant=$(grep '^POOLER_TENANT_ID=' .env | cut -d= -f2-)
  docker compose exec -T db psql -U supabase_admin -d _supabase -v ON_ERROR_STOP=1 -v tenant="$tenant" <<'SQL'
  delete from _supavisor.users where tenant_external_id = :'tenant';
  delete from _supavisor.tenants where external_id = :'tenant';
  SQL
  docker compose --profile pooler up -d --no-deps --force-recreate supavisor
  ```

## Connect from other devices

If another computer or phone cannot connect, work through this [checklist](https://gugu.nextmind.space/help/en/developers/deploy-errors/).

Stuck for half a day, or nobody to look after the server? You can [apply for our official deployment service](https://gugu.nextmind.space/en/contact/?topic=deployment).

The API listens on `127.0.0.1:8000` of the server only (`API_GW_HTTP_PORT` in the stack's `.env`). Put an HTTPS reverse proxy on the same machine in front of it. With nginx, set the domain and the two certificate paths, then save this as `/etc/nginx/conf.d/gugu.conf`:

```nginx
map $http_upgrade $connection_upgrade {
  default upgrade;
  ''      '';
}
server {
  listen 443 ssl;
  server_name gugu.example.com;
  ssl_certificate     /etc/nginx/certs/gugu.example.com.pem;  # with the intermediate certificates
  ssl_certificate_key /etc/nginx/certs/gugu.example.com.key;

  client_max_body_size 0;  # nginx refuses uploads above 1 MB otherwise
  location / {
    proxy_pass http://127.0.0.1:8000;
    proxy_http_version 1.1;
    proxy_set_header Host $http_host;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection $connection_upgrade;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_buffering off;
    proxy_request_buffering off;
    proxy_read_timeout 1h;
    proxy_send_timeout 1h;
  }
}
```

The certificate must come from a public authority such as Let's Encrypt. Certificates of a company's own authority are not supported. A server that only the internal network can reach can have a public certificate too: request it with DNS validation.

Check and load it with `nginx -t && nginx -s reload`. Any other proxy works if it forwards WebSocket upgrades, does not limit the size of a request and does not close quiet connections early. Keep the other ports private.

The proxy must add the visitor's address to `X-Forwarded-For`, as the line above does. The sign-in page for `gugu-server login` shows that address and limits requests by it. Setup counts one proxy in front of the gateway when the public URL is HTTPS. With more, set `GUGU_EDGE_PROXY_HOPS` in `.env` to the number of addresses added on the way, the gateway's included, and rerun setup.

In the stack's `.env`, set `SUPABASE_PUBLIC_URL` to your HTTPS origin without a trailing slash, `API_EXTERNAL_URL` to that origin plus `/auth/v1`, and `SITE_URL` to the appropriate return site. Replace the local test inbox with your SMTP provider's `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASS`, `SMTP_ADMIN_EMAIL` and `SMTP_SENDER_NAME`. Some providers want an authorization code or app password in `SMTP_PASS` instead of the mailbox password. Setup allows 200 sign-in mails an hour. To follow your provider's limit, set `GOTRUE_RATE_LIMIT_EMAIL_SENT` in `.env` and rerun setup.

If this server has its own website or remote-tunnel relay, set `GUGU_SITE_ORIGIN` (an https origin), `GUGU_PUBLIC_RELAY_URL` and `GUGU_SERVER_DOWNLOAD_BASE` (where server packages built for this backend are published) in the same `.env` and rerun setup. A client connected by address then gets them from `server-info`; unset, it has neither. **Setting `GUGU_PUBLIC_RELAY_URL` makes the value public:** `server-info` needs no sign-in, so anyone who can reach the server reads it, including the relay token in the URL. The `GUGU_RELAY_URL` used to build clients is never sent.

The sign-in mail is in English and Chinese. To change its subject, set `GOTRUE_MAILER_SUBJECTS_CONFIRMATION` (a new address) and `GOTRUE_MAILER_SUBJECTS_MAGIC_LINK` (a returning one) in `.env` and rerun setup. To change its body, edit `volumes/gugu-mail/otp.html` and keep the six-digit code `{{ .Token }}`.

Rerun the installation command and rebuild the client with the updated public configuration. Only the public URL and public anonymous key are needed for API access. Keep server credentials on the host. The website, relay and server package site are separate optional client settings.

## Collaborative documents

Linux setup builds the bundled document service with Docker, once for each version of its source. The build needs network access to the pinned Node image and the package registry. It uses the same origin as the Supabase API. Forward WebSocket upgrades for `/files` and keep `/files/` available for HTTP reads. Both routes reach the container through Envoy. Its admin port stays internal. The original Envoy templates stay in place.

Setup creates a limited login called `gugu_files_app` under the existing `gugu_files` role. Back up the private `volumes/gugu-files/private` directory with the stack. Its database connection file is reused, and the service key set is refreshed from the Edge configuration during setup. Rerun setup after a key rotation. Do not commit the stack directory, copy its contents into the client, or print its configuration.

Check `docker compose ps gugu-files` and confirm that `capabilities()` includes `collab_files`. An anonymous WebSocket request to `/files` should return 401. A regular HTTP authorization header alone does not establish a document session. To check editing, open the same Markdown file from two signed-in clients, type on both and reopen it. For a custom setup, see [document service configuration](files-service.md). Supabase Cloud setup does not install a Docker service.

## Keep files on OSS and CDN

By default attached files stay on the server's disk. The server can keep them in an [Alibaba Cloud OSS](https://www.alibabacloud.com/help/en/oss/) bucket instead and serve downloads through Alibaba Cloud CDN. Decide before the first file is sent: setup does not move files between the two, and it refuses a change that would leave files unreadable. While the store changes, setup stops the server, so plan a short downtime.

Prepare these with your provider first. Setup cannot create or check them.

- **Bucket:** private, and versioning never turned on. Uploads are refused if it was ever enabled.
- **CORS rule on the bucket, and the same response headers on the CDN domain:** origin `*`; methods `GET`, `HEAD`, `PUT`, `POST`; any request header; expose `Content-Length`, `Content-Range`, `Accept-Ranges`. Apps upload to the bucket and download from the CDN directly.
- **Lifecycle rules:** under `staging/`, delete objects and abort incomplete multipart uploads after one day. Under `u/`, only abort incomplete multipart uploads. Never expire objects under `u/`: they are the files. With `ATTACHMENTS_OBJECT_PREFIX`, put the prefix in front of both.
- **CDN domain:** HTTPS with a public certificate, the private bucket as its origin, and URL authentication type A. Note the validity period you set there.
- **Access key:** a RAM user limited to this bucket and domain, allowed `oss:PutObject`, `oss:GetObject`, `oss:DeleteObject`, `oss:ListParts`, `oss:AbortMultipartUpload`, `oss:GetBucketVersioning` and `cdn:RefreshObjectCaches`.

Then add all nine settings to the stack's `.env`:

| Key | Value |
|---|---|
| `OSS_REGION` | Region ID without the `oss-` prefix, such as `cn-hangzhou` |
| `OSS_BUCKET` | Bucket name |
| `OSS_ENDPOINT_PUBLIC` | Endpoint the apps upload to, host name only, such as `oss-cn-hangzhou.aliyuncs.com` |
| `OSS_ENDPOINT_INTERNAL` | Endpoint the server reads from: the `-internal` one on a cloud server in the bucket's region, otherwise the public one |
| `OSS_ACCESS_KEY_ID`, `OSS_ACCESS_KEY_SECRET` | The access key |
| `CDN_DOMAIN` | CDN domain, host name only |
| `CDN_AUTH_KEY_PRIMARY` | Primary key of the type A authentication |
| `CDN_AUTH_TTL_SECONDS` | The validity period set on the CDN, such as `1800` |

`ATTACHMENTS_OBJECT_PREFIX` is optional: a directory in the bucket for this server, such as `gugu`, for a bucket that several environments share.

Rerun the installation command. With all nine set, the functions use OSS, and setup connects them to the file service, which reads each upload to check it. Setup generates the key between them, `GUGU_FILES_INSPECT_SECRET`, in `.env`. With some but not all set, setup names the missing ones and stops. The server needs outbound HTTPS to both OSS endpoints.

Setup does not contact OSS or the CDN. After it, send a file from one account, download it from another, and check the object in the bucket. The [transfer limits](#transfer-limits) apply to OSS too.

Keep the settings for as long as the server holds files. A new access key or CDN key takes effect after you change `.env` and rerun setup.

## Transfer limits

A new server starts with 25 MiB per file, 1 GiB of storage and 4 GiB of downloads per month, for the whole server as well as for each account and group. Raise them to what your disk or bucket and your traffic allow. This sets 200 MiB per file, 500 GiB of storage and 1 TiB of downloads; an account or group can then use as much as the whole server. From the stack directory:

```sh
docker compose exec -T db psql -U postgres -v ON_ERROR_STOP=1 <<'SQL'
update chat.file_transfer_limits set updated_at = now(), settings = settings || jsonb_build_object(
  'file_max_bytes',         200 * 1024::bigint ^ 2,
  'storage_global_bytes',   500 * 1024::bigint ^ 3,
  'storage_account_bytes',  500 * 1024::bigint ^ 3,
  'storage_group_bytes',    500 * 1024::bigint ^ 3,
  'download_global_bytes',  1024 * 1024::bigint ^ 3,
  'download_account_bytes', 1024 * 1024::bigint ^ 3,
  'download_group_bytes',   1024 * 1024::bigint ^ 3
)
where scope = 'global' and scope_id = '*'
returning jsonb_pretty(settings);
SQL
```

The change applies to the next request, and rerunning setup keeps it. [File transfer budgets](file-transfer-budgets.md#deployment-settings) describes each key and the rows that limit one account or group.

With files on the server's disk, leave the `file_max_bytes` line out. The `attachments` bucket holds a single file to 25 MiB, and with a higher `file_max_bytes` a larger upload is refused as `not_configured`. The Edge worker hashes these files too, so [read about larger files](self-hosting.md) before raising the bucket's limit.

## Back up

From the backend checkout:

```sh
pnpm run backup:linux --stack-dir ../gugu-stack --to /path/to/backups
```

The command stops the services, writes one archive and starts them again. It goes on if your connection drops, and Ctrl-C starts the services too. The target needs as much free space as the server holds. To keep the database or files on another disk, mount it at `volumes/db/data` or `volumes/storage`: the command refuses a symbolic link there. The archive holds the whole stack directory (database, uploaded files, `.env`, document service login) and the Compose project's `db-config` volume. **Without that volume the secrets stored in the database cannot be decrypted**, so a copy of the directory alone is not a backup. The archive contains every key and message: keep it private and keep a copy on another machine.

**With [files on OSS](#keep-files-on-oss-and-cdn), the attached files are not in the archive.** It holds their records and the OSS keys, not their bytes. Protect the bucket separately, for example by replicating or copying it to another bucket, and keep objects the server still refers to. An old backup restored later cannot bring back files deleted from the bucket since. Do not try out a restore with the live bucket configured: the copy would delete and expire objects in it.

## Restore

On the new machine, install the tools listed at the top and check out the backend source the server ran, or a newer one. Then:

```sh
pnpm install --frozen-lockfile
pnpm run restore:linux --from /path/to/backups/gugu-DATE.tar.gz --stack-dir ../gugu-stack
pnpm run setup:linux --stack-dir ../gugu-stack
```

`restore:linux` needs a new directory and refuses a machine that still has containers or a volume of the same installation. Add to the last command the options the server was installed with, such as `--extension`. Afterwards sign in, read an old message and download an old file. If the address changed, update the URLs in `.env` before running setup. A backup made by root has to be restored by root, and one made by an ordinary user by an ordinary user. A restore that fails removes what it made.

To go back after a failed upgrade, restore the backup taken before it. On the same machine, run `docker compose down` in the stack directory, rename that directory, remove the `<COMPOSE_PROJECT_NAME>_db-config` volume named in its `.env`, then restore into the original path and run setup from the previous source. The archive holds that volume too. Delete the renamed directory only after you have checked the restored server.

Do not set up a new, empty server at an address that clients have already used: they keep the old server's public key, and every request is refused. Restore a backup, which keeps the keys, or use another address.

## Extensions

`--extension <checkout>` installs a second layer together with the backend, such as one your vendor supplies. The same command upgrades both later: update the two checkouts to versions that belong together, back up, and repeat it with the option. Setup refuses to run without the option once the layer is in the database.

With an extension, setup stops the API, the functions and the document service while it installs, and on a server that has accounts it first asks for a backup made in the last 24 hours. If the installation fails, the server stays down and setup says so. Correct the error and run the same command again.

An extension may run programs of its own beside the services, each reachable from this machine only. Setup starts them, replaces their files on an upgrade, and generates the keys they need once, in the stack `.env`.

An extension may start a server with sign-up closed. Setup writes `DISABLE_SIGNUP=true` in the stack `.env` only when it first installs the extension. Later runs, upgrades included, keep that line: if you changed it to `false` by hand, sign-up stays open, where earlier versions of setup closed it again. To close it, set `DISABLE_SIGNUP=true` and run the setup command again.

[`scripts/setup-extension.mjs`](../scripts/setup-extension.mjs) describes what an extension provides.

## Limited network access

Setup downloads only what the machine does not have. An image that is already in the local Docker engine is used without contacting a registry. That includes the document service, whose image is otherwise built here. The Edge Functions download their npm packages at first use and keep them in the Compose project's `deno-cache` volume.

### Install without internet access

A package holds both sources, the Supabase template, every image, the functions' npm packages, Node and pnpm. It also names the client release that was the latest when it was made, read from `https://download.gugu.nextmind.space` (or `GUGU_DOWNLOAD_BASE_URL`): desktop and Android clients of a server set up from it update no further, so none gets ahead of the server, and they move on at their next update check after an upgrade. A server set up from a checkout holds no client back. To make a package, install a test server from the same sources on a machine with internet access and the same processor type, then:

```sh
pnpm run package:linux --template ../supabase-source/docker --stack-dir ../gugu-stack --to /path/to/packages
```

Add `--extension <checkout>` if the server has one. The package holds nothing from the test server except the names of its images.

The other machine needs Docker Engine, Docker Compose, Git, OpenSSL and at least 12 GB of free disk space: 3.5 GB for the package and its contents, 6.1 GB for the images, the rest for a new server. Messages and files come on top. Setup stops before it loads the images if less than 8 GB are left. Keep the unpacked directory: setup, backup and restore read from it. Copy the `.tar` and `.tar.sha256` files there:

```sh
sha256sum -c gugu-linux-*.tar.sha256
tar -xf gugu-linux-*.tar
cd gugu-linux-*/
export PATH="$PWD/tools/bin:$PATH"
(umask 022; mkdir -m 700 ../gugu-stack; cp -a supabase-docker/. ../gugu-stack/; chmod 0700 ../gugu-stack)
cd backend
pnpm run setup:linux --stack-dir ../../gugu-stack
```

With an extension, add `--extension ../extension`. The first run then stops and lists the settings it needs. Fill them in `../../gugu-stack/.env` and run the same command again. Setup ends by starting every function once. If one does not start, it says which. What an extension's installation reports beyond that is in `gugu-setup.log` in the stack directory.

**Upgrade.** This needs 3.5 GB for the new package, 8 GB free after it is unpacked, and room for the backup, which can be as large as the server's data. You can delete the old package after the upgrade. Unpack the new one beside it. From the directory that holds both:

```sh
cd gugu-linux-NEW/
export PATH="$PWD/tools/bin:$PATH"
cd backend
pnpm run backup:linux --stack-dir ../../gugu-stack --to ../../backups
pnpm run setup:linux --stack-dir ../../gugu-stack
```

**Restore on a new machine.** Copy the package the server was last installed or upgraded with, and the backup, there. Do not copy the template: the backup brings its own stack directory, and `gugu-stack` must not exist yet.

```sh
sha256sum -c gugu-linux-*.tar.sha256
tar -xf gugu-linux-*.tar
cd gugu-linux-*/
export PATH="$PWD/tools/bin:$PATH"
cd backend
pnpm run restore:linux --from /path/to/backups/gugu-DATE.tar.gz --stack-dir ../../gugu-stack
pnpm run setup:linux --stack-dir ../../gugu-stack
```

Add `--extension ../extension` to each setup command if the server has one. The server keeps its ports, address and keys. See [Restore](#restore) for the checks afterwards and for going back after a failed upgrade.

## Upgrade and verify

A shorter walk-through: [backup and upgrade](https://gugu.nextmind.space/help/en/developers/deploy-upgrade/).

### Upgrading from a version before 2027-01-01

Read this before you upgrade.

**Two tables are dropped with their rows:** `chat.channel_connections` (the built-in WeChat connections, including their sealed tokens) and `chat.catch_up_summaries`. The backup below holds them. To keep the rows in a separate file as well, export them while the old version is running, and store the file privately outside the stack. Run this in the stack directory:

```sh
(umask 077; docker compose exec -T db pg_dump -U supabase_admin --data-only -t chat.channel_connections -t chat.catch_up_summaries postgres > ../gugu-dropped-tables.sql)
```

**Behind more than one proxy, set `GUGU_EDGE_PROXY_HOPS`.** The sign-in page for `gugu-server login` now limits requests by the visitor's address. Setup counts one proxy in front of the gateway when the public URL is HTTPS. With more, for example a CDN or load balancer in front of that proxy, set `GUGU_EDGE_PROXY_HOPS` in `.env` to the number of addresses added on the way, the gateway's included, before you rerun setup.

**Two things behave differently afterwards:**

- A group created before group limits existed that still has a limit of 100 members no longer has a limit of its own. This includes a group whose owner chose 100. The owner can set it again.
- A group with its invite link switched off becomes invite-only. The same people can get in as before, and members are not notified.

### Steps

Schedule downtime and take a [backup](#back-up) first. Then update the source in the backend checkout, run `pnpm install --frozen-lockfile` and repeat the same installation command against the original stack directory. The command first compares the migration ledger with the source. If the source cannot upgrade this server, it says why and ends, and the server keeps running: use a version made for this server or a newer one. Otherwise it applies missing releases and refreshes the deployed Edge Functions. Setup manages the Gugu function directories and `_shared`, plus the Compose override. Keep local configuration in `.env`. The OTP template is created under `volumes/gugu-mail/otp.html` if absent. Preserve the six-digit code when editing it.

Check service health with `docker compose ps` in the stack directory. A repeat installation with no new releases should report zero applied. Sign in and confirm the previous messages and file downloads still work. If setup stops, fix the reported error and rerun it. Preserve the database, keys and release ledger. Upgrading Supabase itself is a separate [upstream operation](https://supabase.com/docs/guides/self-hosting/updating).

The repository's Linux upgrade check installs an earlier release, signs in two test users, sends a message and a file, changes one transfer limit, upgrades and reruns setup. It then installs a sample extension, interrupts that installation once, and restores a backup into a new directory. It checks the original reader session, message text, file bytes, custom settings, service role, capability list and document WebSocket after each run. The check uses `--source-dir` to select a trusted checkout for the initial installation. This option executes the selected checkout’s installer code and deploys its functions.
