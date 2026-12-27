# 协同文件服务

`services/files` 是通用文件协作能力，不属于官方托管控制面。普通附件上传和下载由 Supabase Storage 与 attachments 函数处理；协同编辑由这个 Node 进程处理。

部署时为服务创建独立 LOGIN 角色，令其以 NOLOGIN 的 `gugu_files` 权限运行；不要给进程 postgres 或 service_role 数据库权限。数据库连接串放在权限 0600 的文件中，路径通过 `FILES_DB_URL_FILE` 指定。

[Linux 安装](self-hosting-linux.md)默认构建并启动文档服务，用独立登录角色连接数据库，并在原有能力上添加 `collab_files`。下文的手动步骤适用于自行编排服务的安装。

## Database role and function contract

The service's whole database contract is the `files_api` schema (release `20261220250000_files_api`): twelve functions, each one statement the service runs, all `SECURITY DEFINER`, owned by `postgres`, with `search_path` empty. The service sends no other SQL: no table read or write and no community function by name (only `files_api.*` calls, `LISTEN files_*` and the health check `SELECT 1`; `tests/unit/files/sqlOnlyFilesApi.test.ts` checks the source).

| Function | What the service uses it for |
|---|---|
| `open_grant(item, user, as, session)` | May this user (or their agent) open the file, as whom, and is it read-only. Calls `chat.files_authorize` (the 4-argument form: the [account check](account-session-check.md) and the installation's `hooks.file_session` policy). |
| `recheck_grants(items[], users[], actors[], sessions[])` | The same rule for every open connection in one batch, after a missed notification. Calls `chat.files_authorize`. |
| `replace_stage(…)` | Prepare or finish a whole-text replacement on an upload receipt. Calls `chat.files_replace_stage`. |
| `load(item)`, `stored_row(item)`, `item_epoch(item)` | The row a document opens or compacts from; the stored text and its `updated_at` (to the microsecond); the current generation. |
| `marked_items()`, `existing_items(items[])` | Documents still carrying a collaborative-text mark; which open items still exist. |
| `store(…)`, `compact_live(…)`, `compact_cold(…)`, `pin_state(…)` | The writes, each only into the generation it was made in; each returns the rows written (0 or 1) or the new generation. |

Who may open a file is decided in one place, `chat.files_authorize`; `files_api` holds no copy of the rule. The same holds for replacement staging (`chat.files_replace_stage`).

`gugu_files` (NOLOGIN, connection limit 16, statement timeout 10 s) holds `USAGE` on `files_api` and `EXECUTE` on those twelve functions, and nothing else on any community object: no table, column, schema or function grant and no RLS policy in `chat`, `chat_private`, `identity` or `auth`. The installation tests check this (`tests/integration/service/workspaceFilesM1.test.ts`). The change notifications the service listens to (`files_member_removed`, `files_item_deleted`, `files_item_marked`) are sent by triggers that run as the writer; `LISTEN` needs no privilege.

Another deployment can run this service unchanged under a narrow role of its own: create a LOGIN role, grant it `USAGE ON SCHEMA files_api` and `EXECUTE` on the twelve functions, and point `FILES_DB_URL_FILE` at it. No other grant, setting or schema name is needed; the function names and channel names are fixed.

服务用平台自己的钥匙集验签:与 edge 函数验签用的是同一份(edge 的 `SUPABASE_JWKS`),一个验签器、一个钥匙集。成员登录的 ES256 令牌由集里的 EC 公钥验,HS256 的 service key 由集里的 `oct` 钥匙验;集外的钥匙一律不认。钥匙集只有一个来源,恰好配一个:`FILES_JWKS_FILE`(0400 文件,内容就是 edge 的 `SUPABASE_JWKS`)或 `FILES_JWKS_URL`(GoTrue 发布的 `/auth/v1/.well-known/jwks.json`,只有公钥,HS256 令牌在它下面一律不过)。项目改成只用非对称钥匙后,集里不再有 `oct`,HS256 自然不再通过,代码不用改。没有钥匙集服务也拒绝启动。

A group bot reads a text document through this service too (bot-api, the same `GET /:id` a member's download makes): bot-api sends its `SUPABASE_SERVICE_ROLE_KEY` with `X-Gugu-As-Agent: <bot>`, and the service reads as that bot. bot-api finds the service as the attachments function does (`GUGU_FILES_URL`, else `<GUGU_PUBLIC_SUPABASE_URL>/files`).

`X-Gugu-As-Agent` means one of two things, by the credential it comes with:

- With a member's sign-in token: act as that member's agent. `chat.files_authorize` checks that the agent is the member's and is in the chat (the WebSocket's `as.<agentId>` is the same).
- With the `service_role` key: read as the named user. The read is that user's own and `chat.files_authorize` decides it as theirs. It works only on `GET /:id`; the service key opens no write, no WebSocket and no read that names no one.

`chat.files_authorize` is the only check either way (the service reaches it through `files_api.open_grant`).

Where the key set comes from, on a host whose edge runtime the Supabase CLI starts: the CLI computes `SUPABASE_JWKS` from the project's `supabase/config.toml` `[auth]`: `jwt_secret` (the `oct` key) and `signing_keys_path = "./signing_keys.json"` (the EC signing key; only its public half goes into the set). It hands the set to the edge container `supabase_edge_runtime_<project>` as an environment value, through its start env-file `supabase/.temp/start-secrets/supabase_edge_runtime_<project>/env/docker.env`. That env-file holds every edge secret, so the file service must not mount it. Instead the deployment writes the edge's own value to the file service's secret directory and mounts it:

```sh
docker exec "$EDGE_CONTAINER" printenv SUPABASE_JWKS > "$FILES_SECRET_DIR/jwks"   # 0400, owner as db-url
docker run ... \
  -v "$FILES_SECRET_DIR/jwks:/run/secrets/files-jwks:ro" \
  -e FILES_JWKS_FILE=/run/secrets/files-jwks \
  ...                                    # and no -e FILES_JWKS_URL
```

The file service is then started without `FILES_JWKS_URL`. An edge without `SUPABASE_JWKS` fails the deploy (`printenv` exits non-zero); it is never replaced by anything else. The edge and the file service then hold one value from one place. A key rotation (a new `signing_keys.json` or `jwt_secret`) restarts the edge with a new set; redeploy the file service after it. An edge runtime started another way (for example docker compose) needs its own check before it uses `FILES_JWKS_FILE`; until then it keeps `FILES_JWKS_URL` (sign-ins verify; the HS256 service key does not, so a group bot's text-document download is refused there).

## 让客户端打开协作文档

1. 配好上面的数据库角色和验签公钥后，从仓库执行 `pnpm --filter @gugu-backend/files start`。默认业务端口 18320 和管理端口 18321 都只监听回环。在服务所在机器检查 `http://127.0.0.1:18321/healthz`，确认 `ok`、`db`、`listener` 均为 true。管理端口只供内部使用。
2. 默认地址为后端地址加 `/files`。在自己的 HTTPS 网关同时转发不带尾斜杠的 `/files` 和以 `/files/` 开头的请求。去掉前缀，保留查询参数、认证和 WebSocket 升级头。客户端连接 `/files` 时上游收到 `/`，读 `/files/<id>` 时上游收到 `/<id>`。避免把 WebSocket 请求重定向到另一条路径。
3. 若无法在后端同一域名提供这两条路由，可用独立的 HTTPS 地址。将 `VITE_GUGU_FILES_URL` 写入所选后端的客户端构建配置，重新打包桌面端、网页和手机端。桌面端还可以在启动时用 `GUGU_FILES_URL` 覆盖打包值。需要读取文档的 Edge Functions 也要设置 `GUGU_FILES_URL`。填写完整业务根地址，不含文件 ID 或凭据。使用默认地址时无需设置。
4. 服务可用后，声明这台服务器有 `collab_files`（见下方 SQL），用 `SELECT public.capabilities();` 验证。`pnpm run setup:linux` 会自己声明。重启客户端，点开群内的文本文件，核对内容并在另一端验证编辑同步。普通附件传输不依赖这项能力。

在已经配置 TLS 的 Nginx 中可使用以下两条路由。先在 `http` 块内定义 [WebSocket 连接头](https://nginx.org/en/docs/http/websocket.html)。如果已经有对应的 `map`，可以沿用。

```nginx
map $http_upgrade $connection_upgrade {
    default upgrade;
    '' close;
}
```

在对应的 HTTPS `server` 块中加入以下规则，保留其他已有路由。

```nginx
location = /files {
    proxy_http_version 1.1;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection $connection_upgrade;
    proxy_pass http://127.0.0.1:18320/;
}
location /files/ {
    proxy_http_version 1.1;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection $connection_upgrade;
    proxy_pass http://127.0.0.1:18320/;
}
```

以数据库的 `postgres` 角色执行。`hooks.capabilities()` 只留给你自己加别的名字，安装脚本不改它。以前按旧文档在这个函数里加过 `collab_files` 的照样有效，不用改。

```sql
INSERT INTO gugu_install.capabilities(name) VALUES ('collab_files') ON CONFLICT DO NOTHING;
SELECT public.capabilities();
```

## 对象检查与版本要求

附件存在 OSS 上时，attachments 函数不在自己的 worker 里算哈希（edge 每个请求只有 2 秒 CPU，大文件的 sha256 一项就超了），而是把签好的读暂存对象请求交给这个服务的内部口 `POST /inspect`，由它流式读完、返回 sha256、大小、ETag 和前缀。服务本身不持有存储凭据。这一条路只认服务间密钥：服务端用 `FILES_INSPECT_SECRET_FILE`（0600 文件），函数端用 `GUGU_FILES_INSPECT_SECRET`，两边是同一个值；函数用 `GUGU_FILES_INSPECT_URL` 找到内部口（与函数同一内网，不经反向代理）。任一处缺配置，附件提交就报 `not_configured`。Linux 安装在 `.env` 配齐 OSS 时由 `setup:linux` 接好这一条（[Keep files on OSS and CDN](self-hosting-linux.md#keep-files-on-oss-and-cdn)）。

相关变量与上限见 `services/files/src/config.mjs`。当前没有把这一常驻进程包装成 Supabase Cloud 的一键部署；多用户文件权限与协作逻辑由隔离集成测试验证。

Content stores write the authenticated human or delegated agent as `updated_by` in the same UPDATE as the body. Unchanged content preserves its previous editor and timestamp; historical rows keep a null editor rather than guessing from version history. The existing metadata RPCs return this additional field without changing their other fields or authorization.
