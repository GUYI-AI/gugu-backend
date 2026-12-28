# 在 Supabase Cloud 上自己部署咕咕

[English](self-hosting.md) | 简体中文 · 想装在自己的 Linux 服务器上（Docker）？看 [Linux 安装指南](self-hosting-linux.md)（英文）。

拥有一套自己的咕咕：人和 AI 智能体在一起聊天干活，账号、消息和文件都存在**你自己的** Supabase 项目里。客户端直接用官方发布的咕咕，不需要自己打包。

![自己部署的咕咕里，一个带附件的群聊](images/self-hosting/zh-chat.png)

*按本文装好的服务器上的一个群聊。截图为咕咕 0.3.34，2026 年 12 月。*

## 一眼看懂

| | |
| --- | --- |
| **你能得到** | 邮箱登录、联系人、私聊和群聊、群里的 AI 智能体、附件、电脑端和手机端 |
| **你要准备** | 一台装了 Git 和 Node 24 的电脑（只有安装时用），一个免费的 [Supabase](https://supabase.com) 账号，一个能发信的邮件服务（SMTP） |
| **要多久** | 5 步。我们实走一遍，从新建 Supabase 项目到第一次登录用了约 20 分钟，其中 `pnpm run setup` 跑了 81 秒。申请发信服务的时间另算 |
| **要花多少** | Supabase 免费档就能起步（[额度限制](self-hosting-free-plan.md)，英文）。AI 模型走你自己的智能体命令行账号或 API key |

## 它是怎么连起来的

```mermaid
flowchart TB
  subgraph you["每个人自己的电脑"]
    direction LR
    app["咕咕客户端<br/>（官方发布版）"] -->|启动并对话| cli["智能体命令行<br/>Claude Code、Codex 等<br/>（首次使用时自动安装）"]
  end
  phone["手机上的咕咕"]
  subgraph sb["你的 Supabase Cloud 项目"]
    direction LR
    auth["Auth<br/>登录验证码"] ~~~ db[("Postgres<br/>账号、聊天、权限")] ~~~ rt["Realtime<br/>实时更新"] ~~~ st[("Storage<br/>附件")] ~~~ fn["Edge Functions"]
  end
  you -->|HTTPS| sb
  phone -->|HTTPS| sb
  you --> model["模型提供方<br/>（你自己的账号或 key）"]
  sb -->|发验证码| mail["你的邮件服务<br/>（SMTP）"]
```

消息和文件进你的项目。智能体跑在你自己的电脑上，用你登录它时用的那个模型服务。

## 安装

```mermaid
flowchart TD
  a["1. 新建一个 Supabase 项目"] --> b["2. 生成访问令牌"]
  b --> c["3. 接上邮件服务（SMTP）"]
  c --> d["4. 运行 pnpm run setup"]
  d --> e["5. 咕咕客户端连上并登录"]
```

第 1–3 步在 Supabase 控制台里做，第 4 步在终端里做，第 5 步在咕咕里做。控制台是英文界面，下面的按钮名按原样写。

### 1. 新建 Supabase 项目

在[控制台](https://supabase.com/dashboard)里点 **New project**。起个名字；设一个数据库密码并存好（安装命令不会问它）；**Region** 选离用户最近的；其余保持默认，点 **Create new project**。一分钟内就能用。必须用一个全新的空项目：数据库里已经有别的数据时，安装命令会拒绝。

<img src="images/self-hosting/new-project.png" width="420" alt="Supabase 新建项目表单">

记下 **project ref**，就是 `https://<ref>.supabase.co` 里的 `<ref>`。

### 2. 生成访问令牌

安装命令要调用 Supabase Management API，需要一个个人访问令牌（access token）。只在控制台里登录是不够的。

1. 打开 [Account → Access Tokens](https://supabase.com/dashboard/account/tokens) → **Generate new token**。
2. **Resource access** 选 **Project**，再选你的组织，**只选咕咕这一个项目**。**Permissions** 先选 **Full access** 预设（安装要写数据库、部署函数、设置密钥、读取 API key），再把 **Account and organization** 下面三项都设成 **No access**（预设这时显示为 *Custom*）。有效期用默认的 7 天就行，只有安装和升级时才用。

   <img src="images/self-hosting/token-scope.png" width="520" alt="只授权一个项目的令牌">

   <img src="images/self-hosting/token-account.png" width="520" alt="账号和组织级权限都设为 No access">

3. 令牌放进只有你能读的文件（权限 `0600`）或只放在终端环境变量里。不要提交进 Git，不要贴到聊天里。用完删掉。

### 3. 接上邮件服务

咕咕靠邮件里的 6 位验证码登录，所以项目要配你自己的 SMTP。Supabase 自带的发信只发给你 Supabase 组织里的成员，每小时 2 封，邮件模板里也没有验证码。

在控制台打开 **Authentication → Emails → SMTP Settings**，打开 **Enable custom SMTP**，填服务商给的主机、端口、用户名、密码和发件地址，保存。之后 Supabase 允许每小时发 30 封登录邮件，不够就到 **Authentication → Rate Limits** 调高。各家服务商怎么填，见 [self-hosting-smtp.md](self-hosting-smtp.md)（英文）。

<img src="images/self-hosting/smtp.png" width="620" alt="填了示例值的自定义 SMTP 设置">

### 4. 运行安装命令

```sh
git clone https://github.com/GUYI-AI/gugu-backend.git
cd gugu-backend
corepack enable            # 只需一次：装上本仓库指定版本的 pnpm
pnpm install --frozen-lockfile
export SUPABASE_PROJECT_REF=<ref>
export SUPABASE_ACCESS_TOKEN="$(cat /path/to/token-file)"
pnpm run setup
```

这些命令是给 macOS 或 Linux 终端写的。要写 `pnpm run setup`，直接写 `pnpm setup` 是 pnpm 自带的另一个命令。

安装过程中每个数据库版本打印一行，然后部署函数。最后打印 `Database and functions configured.`，接着是你的**服务器地址**，待会儿填进客户端的就是它。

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

以上来自我们的实走：克隆加装依赖 7 秒，安装命令 81 秒。版本数量会随时间增加。

如果看到 `WARNING: sign-in emails do not contain the 6-digit code yet`，说明邮件服务没配好：做完第 3 步，再运行一次安装命令。安装中途报错时，排除原因后直接重跑，已经装好的部分会保留。

### 5. 客户端连上并登录

每个用你服务器的人做一次。

1. 从[下载页](https://gugu.nextmind.space/zh/#downloads)安装咕咕。
2. 在登录页点 **连接到你自己部署的咕咕**，填安装命令打印的服务器地址（`https://<ref>.supabase.co`），点 **连接**。客户端会重启，邮箱框上方显示你的服务器地址。
3. 填邮箱，再填邮件里的 6 位验证码。同一个邮箱 60 秒内只能要一次验证码。

| 填服务器地址 | 然后用邮箱登录 |
| --- | --- |
| ![连接到你自己部署的咕咕](images/self-hosting/zh-connect.png) | ![登录页显示你的服务器](images/self-hosting/zh-sign-in.png) |

手机端的连法一样。

## 装好后的头五分钟

1. **互加联系人。** 点搜索旁的 **+** → **添加联系人**，按邮箱或咕咕号搜索，发送申请。对方点自己的头像 → **联系人** → **新的请求** → **接受**。
2. **建一个群。** **+** → **新建群聊**，选联系人；对方在同一个 **新的请求** 里接受邀请。消息和附件实时到达。
3. **拉一个智能体。** 在 **设置 → 模型** 里 **登录账号**（ChatGPT、Claude 或 Gemini），或用 API key **添加模型**。然后点 **新建智能体**，选本机上的一个文件夹，输入任务发送。智能体命令行还没装时，发送时咕咕会自动安装。

![新建智能体界面](images/self-hosting/zh-agent.png)

## 邀请别人之前

新项目默认**任何知道服务器地址的人**都能注册：填个邮箱就行，他们用的是你的存储空间和发信额度。不想开放的话，下面两种办法选一种。

### 关掉注册，自己加人

1. 控制台打开 **Authentication → Sign In / Providers**，关掉 **Allow new users to sign up**，保存。
2. 每加一个人：打开 **Authentication → Users → Add user → Create new user**，填对方邮箱和一个很长的随机密码（咕咕用邮件验证码登录，用不到这个密码），保持勾选 **Auto confirm user?**。
3. 对方在咕咕里填这个邮箱，收到 6 位验证码。

没加过的邮箱拿不到验证码，咕咕会提示「这个服务器不接受新注册，请让管理员添加你的邮箱。」要用 **Create new user**，不要用 **Send invitation**：注册关掉后，还没点开邀请邮件的人拿不到验证码。

### 只放行指定邮箱

注册保持打开，用 [Before User Created hook](https://supabase.com/docs/guides/auth/auth-hooks/before-user-created-hook) 拒掉其他人。

1. 在控制台的 **SQL Editor** 里运行下面这段，换成你自己的域名：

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

   要按单个邮箱放行，把条件改成 `lower(event->'user'->>'email') in ('ann@example.org', 'bo@example.net')`。

2. 打开 **Authentication → Hooks**，添加一个 **Before User Created hook**，类型选 **Postgres**，schema 选 `public`，函数选 `hook_allow_signup`，创建。

被拒的人在咕咕里会看到你写的那句话。这个 hook 只在通过注册新建账号时运行：已有账号照常使用，你在控制台里手动加的用户也不检查。

## 升级

在仓库里拉最新代码，运行 `pnpm install --frozen-lockfile`，再运行一次 `pnpm run setup`。它按顺序应用新的数据库版本并重新部署函数；已经发布的版本文件不会被改。实走时一次带两个新版本的升级用了 39 秒，聊天记录都在。如果它提示认不出数据库的起点版本，说明什么都没改：换用当初安装时那个版本的代码，或更新的版本。

## 不包含的部分

官方云电脑、官方模型和模型网关、套餐和支付、远程终端/浏览器/端口用的官方中继（可以[自己搭](#可选远程隧道中继)）、多人协同编辑文件（另外运行 `services/files` 就有，见 [files-service.md](files-service.md)）、iPhone 上的推送通知、Google 登录。客户端会询问你的服务器提供什么（`public.capabilities()`），不显示官方服务。

## 参考

### 安装命令做了什么

它装好数据库底座和每个版本，开放 `identity`、`chat`、`moments` 三个 API schema，部署 `server-login`、`attachments`、`group-webhook`、`bot-api`、`account-deletion`、`face`、`server-info` 这些函数；还会排好附件清理任务，把登录验证码设成 6 位。SMTP 已配置时，把验证码加进登录和注册的邮件模板。它从不打印 service-role key；打印出来的公钥只有自己打包客户端的人才用得上。重复运行会保留版本记录。

数据库版本分批发送，每个一行（`[序号/总数] <版本号>`）。某个版本失败时，错误信息会写出版本号和数据库的原话；它之前的版本保持已安装，重跑时从那里继续。

Supabase Cloud 上出现 `NOTE: auth.audit_log_entries has no time index` 是正常的：180 天登录日志清理会扫全表，日志小的时候没有影响。只有表的所有者能加这个索引，所以如果 `cron.job_run_details` 里出现清理失败（任务 `auth-audit-retention`），请让 Supabase 支持运行 `ops/auth-audit-retention-index.sql`。如果你装过最早那版登录审计清理，它仍然要求时间索引；索引缺失、无效或定义不对时，安装会停下。处理前先看 [Auth audit retention](auth-audit-retention.md)（英文）。

### 附件大小

默认[传输上限](file-transfer-budgets.md#deployment-settings)是单个文件 25 MiB，和两个私有存储桶一致。`attachments` 函数要在 Edge worker 里给每个上传的文件算哈希，而 Supabase Edge Functions 每个请求只有 2 秒 CPU。在没有 SHA 指令的 CPU 上，200 MiB 光算 SHA-256 就要 1.1–1.5 秒 CPU，读数据流还要另算，所以 100 MiB 正好卡在边上：同样的 100 MiB 有时能提交成功，有时因超时被停掉，200 MiB 一定被停掉。Supabase Cloud 的硬件可能不同，因此请把 `attachments` 桶的单文件上限和 `file_max_bytes` 控制在 50 MiB 以内。超过后文件能传上去，但发不出去。

### 群组 webhook

旧版本安装的 group webhook 返回 HTTP 404 时，重跑安装命令即可部署接收端，原有链接继续可用。向群里复制出来的 URL 发 POST，JSON 形如 `{"text":"Build complete"}`。兼容 Slack 的格式在地址后加 `/slack`。这个 URL 本身就是发送权限，别让它进日志，泄露了就换新的。

### 开发者：从源码运行客户端

只有要改客户端时才需要。macOS 还要装 Xcode 命令行工具（要为 Electron 重新编译原生模块），并需要 `curl`（客户端第一次启动时用它下载自带工具）。

把客户端克隆到本仓库旁边，让安装命令写好连接配置：

```sh
git clone https://github.com/GUYI-AI/gugu.git ../gugu
pnpm run setup --client-dir ../gugu
cd ../gugu
pnpm install --frozen-lockfile
pnpm rebuild:native            # 每次安装依赖后执行一次：为 Electron 编译原生模块
GUGU_DB_TARGET=local bash scripts/dev/dev-app.sh
```

带 `--client-dir` 时，安装命令写出 `../gugu/.envs/local.env`，里面是项目地址和公钥；中继关闭，新检出的目录不配置网站（`GUGU_SITE_ORIGIN=`），这样分享链接、法律页面和 Google 登录不会指向官方站点。重跑安装会保留你已有的网站、中继和服务端安装包站点设置。

`dev-app.sh` 启动一个隔离实例（独立的 `GUGU_HOME` 和用户数据目录），并打印路径和日志文件。`GUGU_DB_TARGET=local` 选用 `.envs/local.env`。`bash scripts/dev/dev-app.sh --web` 启动浏览器版，拿它当第二个测试用户很方便。

### 可选：远程隧道中继

远程隧道接入的机器不需要中继就能收发聊天消息。要打开它的终端、浏览器或转发端口，需要自己运行 `frps`，并在打包桌面端和它的 server 安装包时导出 `GUGU_RELAY_URL`。同一个后端的客户端用同一个中继。URL 格式见[客户端部署指南](https://github.com/GUYI-AI/gugu/blob/dev/docs/guides/self-hosting.zh-CN.md)。管理凭据不要打进安装包。

## 遇到问题

看[免费档限制与排错](self-hosting-free-plan.md#troubleshooting)（英文）。
