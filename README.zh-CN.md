# Gugu 基础后端

[English](README.md) | 简体中文

[咕咕](https://github.com/GUYI-AI/gugu) 的社区后端：身份、消息、同步、设备通信、权限和文件能力，运行在你自己的 Linux 服务器或 Supabase 项目上。官方发布的咕咕应用可以直接连接，没有授权密钥，也不需要激活。客户端同样开源（[GUYI-AI/gugu](https://github.com/GUYI-AI/gugu)，修改版 Apache 2.0）。官方运营的托管服务（官方模型、云电脑、支付、手机推送）和团队组织账号不在本仓，社区安装不依赖它们；对你的服务器意味着什么，见[开源范围与自己部署](https://github.com/GUYI-AI/gugu/blob/dev/README.zh-CN.md#开源范围与自己部署)。

本仓按 [GNU Affero General Public License v3.0](LICENSE) 发布；客户端也会用到的 [`packages/files-core`](packages/files-core) 单独按 [Apache License 2.0](packages/files-core/LICENSE) 发布。署名声明见 [NOTICE](NOTICE)。

## 在自己的 Linux 服务器上安装

首次安装先按 [Linux 指南](docs/self-hosting-linux.md) 准备独立的 Supabase Docker 模板目录。安装和升级都运行 `pnpm run setup:linux --stack-dir /path/to/stack`。如果同一台机器上还有客户端源码，可加 `--client-dir /path/to/gugu` 写入客户端连接配置。装好后在官方客户端的登录页点**连接到你自己部署的咕咕**，填服务器地址。升级请使用原目录，保留原有配置和数据。

国内拉取 Docker Hub 镜像慢时，可在 `/etc/docker/daemon.json` 的 `registry-mirrors` 列表中加入可信的 HTTPS 镜像源地址，按 [Docker 指南](https://docs.docker.com/docker-hub/image-library/mirror/#configure-the-docker-daemon) 重载配置。此设置仅适用于 Docker Hub，仍需能访问 `ghcr.io` 和 `public.ecr.aws`。

## 在自己的 Supabase Cloud 中安装

从零开始的图文步骤：[docs/self-hosting.zh-CN.md](docs/self-hosting.zh-CN.md)（[English](docs/self-hosting.md)）；SMTP 配置（英文）：[docs/self-hosting-smtp.md](docs/self-hosting-smtp.md)；免费版限制与排错（英文）：[docs/self-hosting-free-plan.md](docs/self-hosting-free-plan.md)。

需要 Node 24、pnpm 10.28.2、自己的 Supabase 账号，以及一个全新的专用 Postgres 17 项目。

```sh
pnpm install --frozen-lockfile
# 在本机设置 SUPABASE_PROJECT_REF 和 SUPABASE_ACCESS_TOKEN；不要发到聊天或提交 Git。
pnpm run setup
```

工具会检查项目为空，在一个事务里安装基线，再按顺序安装后续 release；然后配置 API schema、部署 `server-login`、`attachments`、`group-webhook`、`bot-api`、`account-deletion`、`face` 和 `server-info`、设置附件回收任务，最后打印服务器地址。在官方客户端的登录页点**连接到你自己部署的咕咕**，填这个地址就能用。自己从源码构建客户端时，加 `--client-dir /path/to/gugu`，它会一并写好客户端的 `.envs/local.env`，保留里面原有的网站、中转和下载站设置。`public.capabilities()` 不提供官方托管和官方模型，客户端就不显示它们。模型在客户端配置你自己的 Claude 账号或 API。

重复运行只接受版本和摘要一致的安装；遇到不认识的 schema 或摘要不同的安装会拒绝，不删除数据，也不改写安装账本。SMTP 与项目管理由安装者负责；客户端靠邮件验证码登录，因此需要配置自己的 SMTP。

## 基线、增量与权限

- `supabase/migrations/20261021000000_foundation.sql` 是基线：包含 RLS、Auth 触发器、Realtime 授权、Storage 策略和维护任务，内容是首个公开版本装完后的样子，只用于新项目。装完过首个公开版本的安装，由 setup 转到这份基线，结构和数据都不变。
- 之后的每个 `supabase/migrations/<版本>_<名字>.sql` 是一个 release，按顺序安装并记入 `gugu_install.releases`。除 `scripts/foundation.mjs` 里登记了新旧摘要的审核改写外，已发布的文件不再修改，改动一律发新文件。
- 新建的 API 函数默认禁止客户端执行，由 release 显式授权。
- 替换函数（`CREATE OR REPLACE`，也包括执行改过的 `pg_get_functiondef` 的补丁）会触发事件触发器 `gg_revoke_public_execute_on_functions`，收回 `PUBLIC`、`anon`、`authenticated` 的 EXECUTE。release 或回滚替换的函数如果要给这些角色调用，必须先记下授权（`aclexplode(proacl)`），替换完再还回去，做法见 `20261219130000_attachment_reply_inherits_recipients.sql`。`service_role` 的授权不受影响。
- 回滚脚本（`ops/rollback-*.sql`）不能让登录和注册排队。在 Supabase 上，`DROP TRIGGER` 和任何改策略的语句，不管目标是哪张表，都会把 Supautils 名单上的 `auth`、`storage`、`realtime` 表全部锁到事务结束，还可能和正在进行的注册互相锁死。`tests/unit/scripts/rollbackSignInLocks.test.ts` 会拦住不照下面写的新脚本：
  - 不写 `DROP TRIGGER`。函数也要删的，写 `DROP FUNCTION … CASCADE`，之前先查 `pg_depend`，确认不会带走别的；函数还有别的触发器在用的，用 `CREATE OR REPLACE TRIGGER` 原地换。
  - `DROP FUNCTION … CASCADE` 也会带走调用这个函数的策略，只锁策略所在的那张表。
  - 躲不开的策略语句放在最后，第一句写在轮询里：短等，拿不到就放手重试。轮询的写法见 `ops/rollback-account-session-check.sql`。
  - 新加指向 `auth.users` 的外键会挡住注册：在脚本开头用同样的轮询，把 `auth.users` 和脚本要锁的其它表一次拿齐。
- 登录前后均可调用 `public.capabilities()` 查看已安装的最新社区迁移时间戳和启用的功能，例如 `{"release":"20261215190000","capabilities":[]}`。功能名只控制入口显示，每个操作仍由数据库鉴权。
- [挂接点清单](extension-surface.json) 列出私有 `hooks` schema 下的函数。扩展可以替换函数体，保留签名、属性和权限。社区迁移只用 `CREATE FUNCTION` 新增挂接点。若接口不兼容，用 `_v2` 等新名字并保留原函数。
- `identity.machine_limits_for(uuid)` 调用 `hooks.machine_limits(uuid)`，默认读取安装级配置。设备所有权、群成员、消息与文件权限都由数据库判定。
- `hooks.storage_object_is_referenced(text, text)` 用于账号擦除和文件回收时判断对象是否仍被引用。默认返回 false，社区规则之外不保留任何对象。内部消息呼叫和已读位置视图不向 API 角色开放。

## 文件服务

附件上传、提交与签名下载使用你自己的 Supabase Storage。两种安装方式均为新库配置单文件 25 MiB、存储 1 GiB、每月下载 4 GiB 的初始限额。重新安装时保留已有设置，详见[文件传输限额](docs/file-transfer-budgets.md)。

Linux 的 `setup:linux` 已经构建并启动协同编辑服务 `gugu-files`，同一台机器上无需再启动一份。用 Supabase Cloud 时，如需协同编辑，请[另行部署文档服务](docs/files-service.md)。没有该服务时，支持只读模式的客户端仍可打开 Markdown。

《人工智能生成合成内容标识办法》要求的标识默认关闭，部署可以声明 `ai_content_label` 打开，见 [AI 生成内容标识](docs/ai-content-label.md)。

## 本地验证

在一台有 Docker 的开发机上运行：

```sh
pnpm test:db:start
export GUGU_INSTALL_TEST_DATABASE_URL='postgresql://postgres:postgres@127.0.0.1:54322/postgres?sslmode=disable'
export GUGU_INTEGRATION_DATABASE_URL="$GUGU_INSTALL_TEST_DATABASE_URL"
pnpm test:installation
pnpm test
pnpm test:integration
pnpm test:db:stop
```

`GUGU_TEST_DB_PORT` 可指定未占用端口。脚本只管理本 checkout 标记的测试项目，数据库只绑定回环地址；stop 会删除这个一次性测试库的卷。安装测试必须使用空库。

客户端仓的 `supabase-contract` 测试项目会连接这个测试库，验证客户端与后端的契约。
