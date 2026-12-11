# 跨 Cloudflare 账号收件

源账号的 Email Routing 将一条指定收件地址规则交给中继 Worker。中继保留 SMTP 信封收件地址和原始 MIME，通过 HMAC 签名的 HTTPS 请求交给主 Cloud Mail。主 Worker 把原信写到独立私有 R2，并写入 D1 收件队列后才返回 HTTP 204；后台解析正文和附件，并按投递 ID 去重。主账号原有的直收入站流程不变。跨账号路径不触发自动回复、转发或 Webhook 通知。当前每封原始 MIME 上限 2 MiB，默认不启用全域收件。

## 部署入口

| Worker | 源码目录 | Wrangler 模板 |
| --- | --- | --- |
| 主 Cloud Mail | `mail-worker/` | `mail-worker/wrangler.relay.example.toml` |
| 源账号中继 | `workers/cloud-mail-relay-linkeng/` | `workers/cloud-mail-relay-linkeng/wrangler.example.toml` |

使用 Node.js 22+、pnpm 和本地 Wrangler profile。两份模板都包含示例值；实际账号、资源 ID、站点域名、管理员和邮箱地址写在忽略提交的 `*.local.toml`，不要替换公开模板。仓库不包含生产 secrets。本分支不启用部署流水线；上游的默认分支工作流不读取中继模板。若已有自动部署，先调整到正确入口，再把本分支合入默认分支。

### 1. 主 Worker

把模板复制为 `mail-worker/wrangler.relay.local.toml`，核对主账号、D1、KV、现有附件 R2、自定义域和 `domain` 列表，保留已有的绑定和变量。为 `relaySpool` 创建**单独的私有 R2**，不可复用附件桶。把 `RELAY_PILOT_ORIGIN` 设置为站点 HTTPS origin（不含路径），`RELAY_PILOT_MAILBOX` 设置为单一跨账号地址；在 Cloud Mail 新建该邮箱。

新实例请先完成原版 Cloud Mail 初始化，确认 D1 已有 `email` 表。绑定已有实例时先核对 D1 ID，再用 `PRAGMA table_info(email)` 确认 `relay_delivery_id` 是否已存在。**已经应用迁移的生产实例只部署代码，不要重跑 SQL。** 对未迁移的新实例保存一个可恢复的备份点，将 `mail-worker/migrations/0001-relay-pilot.sql` 应用于目标 D1 一次。确认迁移、绑定和 secret 均就绪后才将 `RELAY_PILOT_ENABLED` 改为字符串 `"true"`。

从仓库根目录执行：

```sh
pnpm --dir mail-worker install --frozen-lockfile
pnpm --dir mail-worker exec wrangler deploy --config wrangler.relay.local.toml
```

用 Wrangler 的 Secret 功能把 `RELAY_PILOT_SECRET` 写入主 Worker 和源 Worker，值为同一个 32 字节随机密钥的 64 位小写十六进制。不要把值写入配置、命令参数、GitHub 或日志。主 Cloud Mail 原有登录相关 secrets 仍单独管理。

### 2. 源账号中继

把模板复制为 `workers/cloud-mail-relay-linkeng/wrangler.local.toml`。填源账号 ID，确认 `addresses` 仅包含那一个收件地址，与两端 `RELAY_PILOT_MAILBOX` 一致。填同一个主站 `RELAY_PILOT_ORIGIN`，设置同一份 relay secret。源 Worker 不需要公开 HTTP 地址。部署使用**源账号**的 Wrangler profile，例如：

```sh
pnpm --dir mail-worker exec wrangler deploy \
  --config ../workers/cloud-mail-relay-linkeng/wrangler.local.toml \
  --profile cloud-mail-relay
```

在源账号启用 Email Routing 所需 DNS 后，核对该地址的精确匹配规则指向中继 Worker，不用改 catch-all。测试时从外部发一封带附件的邮件，同时检查源账号 Email Routing 活动和主站对应邮箱。中继仅在上游返回 204 时确认投递；上游重定向或暂时失败会交给 SMTP 重试。

如需停用，先暂停源账号的这一条地址规则；确认已有队列处理完，再关闭主端开关。不要为了撤销中继回滚整个主库。更新上游时，从此分支合并上游改动，不要直接用不含跨账号入口的上游版本覆盖当前主 Worker。

## 可选：指定域名全收

1. 两端的 `RELAY_ALLOWED_DOMAINS` 设置为同一组**明确的源账号域名**；不可填通配符，不会自动包含子域名。主端 `domain` 仍保留原有值，并加入这些域名。保留试点邮箱参数可兼容原有精确路由。
2. 主端先上线并验证，再部署源端。现有 D1 迁移不重跑。已创建邮箱正常入箱；未创建的地址保留原 SMTP 收件地址，进入 Cloud Mail 管理员的「无人收件」，不创建账号，不触发转发等副作用。直接收件的设置不受影响。
3. 确认每个域名的 MX 不与现有邮件服务冲突，启用源账号 Email Routing，再把 Catch-all 设为对应中继 Worker。在已确认可接管的区域，可在源端 `addresses` 配置 `*@example.net` 由 Wrangler 维护；如已有规则，则先检查规则归属和优先级，避免静默覆盖。
4. 验证指定域名接受任意地址、排除域未改、原有邮箱仍能入箱。要停用全收，先恢复源账号对应域的 Catch-all，再缩小双方允许范围，避免丢弃尚未处理的邮件。

## 本地验证

```sh
node --test tests/relay/source.test.mjs
```

给 `node tests/relay/integration.mjs /absolute/path/to/index.js` 传入主 Worker 的 Wrangler dry-run bundle 可运行 Miniflare 集成验证（需先安装 `mail-worker` 依赖）。验证签名收件、错误收件地址、重复投递、附件原始字节和私有暂存区。
