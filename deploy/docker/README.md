# Docker 和 Nginx 部署

Nginx 用同一个 HTTPS 地址提供用户端（`/`）和 Vue 管理端（`/admin/`）。Go API、对话 worker、TypeScript Agent Runtime、PostgreSQL、Redis 和 MinIO 在容器网络内运行。网关对外映射 HTTP 和 HTTPS，`GATEWAY_BIND_IP` 可限定监听地址。Redis 接入 API 和 Runtime 共用的内部网络，无主机端口映射，AOF 保存在 `redis-data` 卷。

## 目标主机配置

- 从 [环境变量样例](.env.example) 在目标环境填入配置值。设置 DNS、PostgreSQL 密码、两个不同的服务令牌、`ACCOUNT_CODE_HMAC_KEY` 和 MinIO 的两组凭证。使用 `openssl rand -base64 32` 生成邮件验证码 HMAC 密钥，可使用 `openssl rand -hex 32` 分别生成两组 MinIO 密钥。
- 在 `tls/` 提供下表的证书文件。站点证书应覆盖访问的主机名或 IP。续期后重载 Nginx。私有 CA 签名私钥保存在部署目录之外。
- 在 `config/providers.yaml` 提供首版模型目录。[空目录样例](providers.example.yaml) 可用于初始化，后续由所有者发布模型。首次模型请求触发导入，操作人使用 `BOOTSTRAP_OWNER_SUB`。
- 提供可执行写入器 `config/backend/write` 和 Runtime 解析器 `config/runtime/resolve.mjs`。写入器由 UID 10001 运行，处理 `write`、`exists`，启用邮件时还要处理 `resolve`。解析器由 UID 1000 运行，默认导出异步函数 `(binding, reference, signal) => Promise<string | undefined>`。两端使用同一生产密钥存储和版本化引用。适配器、凭证和服务专用配置由目标环境提供。

| 路径 | 用途 |
| --- | --- |
| `tls/public-fullchain.pem`、`tls/public-key.pem` | 公网证书链和私钥 |
| `tls/internal-fullchain.pem`、`tls/internal-key.pem` | 私网证书链和私钥，证书须包含 `DNS:gateway` SAN |
| `tls/internal-ca.pem` | Go 与 Node.js 校验 `https://gateway:8443` 使用的 CA 证书 |

## Cookie 与同源规则

用户端和管理端共用主机级 `__Host-personal_agent` Cookie，属性为 `Path=/; Secure; HttpOnly; SameSite=Lax`。Go 签发会话并按数据库角色决定登录去向。每次访问管理 API 都检查管理员角色。Nginx 在对外入口屏蔽 `/internal/*`。

浏览器的写请求必须携带与配置站点完全匹配的 `Origin`。网关覆盖转发来源和客户端地址头，API 通过容器网络访问。Nginx 对 SSE 禁用代理缓冲和压缩。

Android 客户端的 `API_BASE_URL` 使用同一个公开 HTTPS 源，保留站点使用的非默认端口。网关通过现有 `/v1/` 路由转发移动端会话请求。Go API 的 3000 端口保持仅容器网络可达。移动端通过 Bearer 令牌访问用户功能，管理员继续用浏览器登录管理后台。

`SESSION_IDLE_TTL` 默认 `30m`，`SESSION_ABSOLUTE_TTL` 默认 `24h`。页面内点击、键盘或滚动触发同源续期，续期受每次登录的绝对时间限制。后台请求和 SSE 只校验。Redis 中每次登录均有独立记录。账号停用、角色变更、密码重置或修改会递增 PostgreSQL 会话版本。旧会话立即失去 API 权限，活跃 SSE 连接在下一次校验时关闭。

## 会话分享

会话 ID 在用户端默认可见。要开放分享，先为 API 配置同一份独立的 `CONVERSATION_SHARE_KEY`，值为 32 随机字节的无填充 base64url 编码。

```sh
openssl rand -base64 32 | tr '+/' '-_' | tr -d '=\n'
```

可以直接使用 `https://${PUBLIC_USER_HOST}`。如使用专用域名，为 `PUBLIC_SHARE_HOST` 配置指向网关的 DNS，公共证书同时覆盖两个主机名。专用域名只路由分享页、静态资源和公开分享 API。网关与 API 使用同一份主机名配置。

部署迁移和网关后，所有者到「会话分享」填写对应 HTTPS 源并启用。用已登录用户生成一条测试链接，并用无痕窗口验证查看、下载和撤销。正向代理、CDN 和日志采集需要保持分享页面与接口的 `no-store` 响应，并排除 `Authorization` 请求头及分享请求、响应的正文。轮换密钥时先关闭分享，更新所有 API 实例后再启用。关闭分享或修改 Base URL 会让既有链接永久失效。

## 初始化与切换

已有账号的演练、切换和回滚见 [账号迁移说明](../../backend-go/README.md#账号迁移与回滚)。空库可按以下命令初始化。将 `BOOTSTRAP_OWNER_SUB` 设为该站点永久使用的首位所有者账号 ID。

```sh
cd deploy/docker
docker compose config --quiet
docker compose up -d --build --wait db redis minio
docker compose run --rm minio-init
docker compose run --rm --build db-migrate
docker compose run --rm db-migrate /usr/local/bin/db bootstrap-owner
docker compose run --rm db-migrate /usr/local/bin/db set-password "$BOOTSTRAP_OWNER_SUB" "$OWNER_USERNAME"
docker compose up -d --build
docker compose ps
```

在管理端配置并测试 SMTP，再通过统一入口验证角色跳转、邮件流程和两台设备的独立会话。常规停止使用 `docker compose stop`。

## 将功能开关交给管理后台

先完成数据库迁移，升级 API、会话 Worker、渲染器、Web 和已部署的 Publisher。旧进程全部退出前沿用部署配置。确认各副本的现有开关值一致，核对 RabbitMQ、表格 Worker 和 SMTP 等已启用功能的依赖。随后以部署人员身份运行一次接管命令。

```sh
docker compose run --rm db-migrate /usr/local/bin/db adopt-feature-settings false false false false false true
```

参数依次是定时任务、定时任务邮件、推荐追问、文件导出、表格模板转换和账号自助服务。示例使用 Compose 默认值。升级现有站点时传入部署实际生效的六个值。接管命令一次性初始化配置，重复执行会保留后台已保存的设置。

接管后，所有者在「定时任务监控」管理定时任务和邮件通知，在「内置能力」管理推荐追问、文件导出和表格模板转换，在「账号」管理自助注册、找回和改密。「发件邮箱」仍用于保存和测试 SMTP。RabbitMQ 及表格 Worker 的 Compose profile 和服务凭据继续由部署维护。后台会显示启用所缺的依赖。

回退旧镜像前，从后台记录当前六个开关，按需要同步旧版 API、Worker 和前端构建配置，保留数据库内容和操作审计。请排空正在执行的工作，并为账号验证码保留原本的有效期窗口再重新升级。旧版的邮件通知依赖账号自助服务，回退到该版本时若两项当前设定不同，先确认采用的旧版状态。再次升级将继续使用已接管的设置。

## 模型计量试运行

### 部署和试算

1. 按发版规则确定发布标签，完成数据库备份。用同一标签部署网关、Go API、会话 Worker 和 Runtime。等待数据库迁移成功，并在启用试算前排空旧实例上的对话、定时任务投递和 QQ 发送，确认它们已退出。
2. 设置 `BILLING_CURRENCY=CNY` 启用钱包和自动定价。配置共享计量凭据后，计费默认对已定价模型启用实扣。已有部署如需试算，可显式设置 `BILLING_METERING_MODE=shadow`。一旦写入钱包币种，后续部署沿用该币种。Go 和 Runtime 共享同一个独立的 `BILLING_METERING_TOKEN`。Go 使用 PostgreSQL 保存账单和结算状态。Compose 的 Runtime 使用 `runtime-billing` 卷，多副本部署为每个 Runtime 配置独立卷。变更计量凭据后重建 API、会话 Worker 和 Runtime。
3. 在「计费 → 价格同步」执行全量同步，或设置定时同步周期。系统按固定汇率 1 USD = 6 CNY 自动应用有效报价。到「模型配置」查看匹配来源和已生效的价格。
4. 将 `BILLING_METERING_MODE` 设为 `shadow`，运行 `docker compose config --quiet`，然后用 `docker compose up -d --wait api conversation-worker` 更新计费模式。检查「计费对账」顶部的计费状态。对 Web、QQ 和定时任务各发送代表性样本，按「试算」和对应渠道筛选。核对最终用量、交付记录、预留估算和理论费用，确认试算没有扣费流水或钱包预留。按模型导出 CSV 留存试算结果。

### 白名单实扣

1. 从管理后台的「账号」获取测试账号 ID。发放小额测试额度，将 ID 用逗号分隔写入 `BILLING_METERING_ACCOUNTS`。确认账号和定时任务、QQ 绑定的归属一致。
2. 设为 `BILLING_METERING_MODE=live`。在多副本环境，将切换中的 API 实例从入口摘除，并暂停旧实例的排程与 QQ 领取，等所有实例更新后恢复流量。单组 Compose 执行 `docker compose up -d --wait api conversation-worker`。在「计费对账」核对生效账号数，处理不存在或停用的账号。
3. 分别使用白名单内外账号验证各可用渠道。白名单内的请求显示在「实扣」报表，按价格快照复算，核对预留、账单和流水。白名单外的请求继续使用原有服务。检查余额不足、交付失败免单和重复用量投递是否按预期处理。保存渠道样本、账单 ID 和核对结果。

### 分批放量

在试点完成后，同一发布版本的所有 API 实例和会话 Worker 使用统一配置。先核对每条付费路由的实际供应商请求和最终用量。Chat Completions 核对输出上限参数，Responses 核对 `max_output_tokens`。用真实的 Web、QQ 和定时任务样本复核交付、理论费用、实际扣款与流水，并检查挂起账单、异常和 Runtime 待投递队列。

CNY 钱包与共享计量凭据已配置时，默认实扣覆盖全部账号。部署显式配置的 `off`、`shadow`、白名单和比例优先。分批放量时，可显式设置 `BILLING_METERING_MODE=live` 和 `BILLING_METERING_ROLLOUT_PERCENT` 为 1 至 100。账号 ID 决定所属批次，提高比例会保留之前入选的账号。白名单账号始终纳入部署范围。小比例放量后，按渠道筛选实扣记录，确认终帧用量、未完成结算和封顶差额，再继续提高比例。

管理后台「计费对账」的「暂停实扣」和「恢复实扣」由所有者确认并填写原因，操作写入审计。生产实例统一升级至支持暂停的版本后，按钮对共享同一数据库的实例立即生效。暂停只影响新请求，既有请求继续结算。恢复沿用当时的部署白名单与比例。

账本巡检每 15 秒检查一批额度，按批次核对剩余、账本分摊与在途预留。新发现的异常出现在「计费对账 → 账本巡检」，并记为 `billing_integrity_mismatch`。Runtime 待投递用量超过 60 秒或队列到达上限时记录 `billing_spool_backlog`，恢复时记录 `billing_spool_recovered`。生产监控按这些事件及已有的 `billing_usage_quarantined`、`billing_spool_flush_failed` 设置告警。

### 暂停和排空

需要长期暂停时，可将 `BILLING_METERING_MODE` 改为 `off`，保留部署币种、计量凭据和 Runtime 数据卷，更新 API 与会话 Worker。对账页显示「已暂停」，之后创建的请求跳过计量，已有请求沿用创建时的阶段、路由和价格。多副本环境先停止入口分发到旧实例，并结束其排程与 QQ 领取，确保新请求走更新后的配置。

在「计费对账」刷新状态，核对待结算数量、到期检查数量、最早请求时间和实际预留。Runtime 缩容、移除凭据或回退到不支持计量的镜像前，等待各实例的待投递用量和 Go 待结算账单排空。可用以下命令读取每个 Runtime 卷的队列数量，排查隔离记录时用 Runtime 日志中的 attempt ID 查询对账详情。

```sh
docker compose exec -T runtime node --input-type=module -e '
import { DatabaseSync } from "node:sqlite"
const db = new DatabaseSync(process.env.BILLING_METERING_SPOOL, { readOnly: true })
console.log(db.prepare("SELECT (SELECT count(*) FROM deliveries) AS inFlight, (SELECT count(*) FROM deliveries WHERE payload IS NOT NULL) AS awaitingReport, (SELECT count(*) FROM quarantined) AS quarantined").get())
'
```

回退应用时保留 PostgreSQL 钱包、账本和用量数据。 [计费实现方案](../../docs/token-billing-implementation.md) · [发版规则](../../docs/release-policy.md)

## 提示词热发布

首次启动时，Go API 将镜像内置的一套提示词写入 Redis，并在尚无生效版本时启用。以后可从部署主机发布同一目录下的 UTF-8 TXT 文件。可发布镜像内的 `/opt/prompts`，也可按以下方式上传修改过的 TXT 后发布。

```sh
docker compose cp ../../backend-go/internal/prompts/. api:/tmp/prompt-release
docker compose exec -T api prompts publish /tmp/prompt-release
docker compose exec -T api prompts current
docker compose exec -T api prompts history
docker compose exec -T api prompts rollback <version>
```

发布和回滚即时生效。失败时命令返回非零退出码，当前版本保留。Redis 持久化卷保存版本内容及发布记录，备份和恢复时需同时保留 PostgreSQL 和 Redis 中的对应数据。

## 资料与文件存储

- 附件问答支持 PDF、TXT、Markdown、DOCX、PPTX、XLSX、CSV 和受支持的图片格式。LibreOffice Impress 和 Poppler 在需要图表或版面信息时渲染所选幻灯片。模型目录的「图片理解」用途在发布前要求通过样图验证。已有部署可通过 `docker compose exec -T api prompts publish /opt/prompts` 发布镜像中的 Intent 提示词。
- 已部署的站点更新环境变量后，运行 `docker compose up -d --build`。Compose 在启动 API 前等待 `db-migrate` 和 `minio-init` 成功。迁移 `0100_attachment_documents.sql` 增加附件解析任务和文本段表，API 镜像包含 PDF 提取所需的 Poppler。
- MinIO 镜像由 [固定版本的上游源码](minio.Dockerfile) 构建。初始化服务创建私有桶 `personal-agent`，为应用凭证授予该桶 `avatars/` 与 `files/` 下的对象读写和删除权限。MinIO API（9000）和控制台（9001）仅在内部 `objects` 网络中可达。对象保存在 `minio-data` 卷中，备份时同时保留 PostgreSQL 与该卷。
- 浏览器通过同源 Go API 上传、预览和下载。头像支持 JPEG、PNG、GIF、WebP，最大 5 MiB，单个附件最大 50 MiB。
- 删除附件或替换头像后，旧对象立即失去 API 访问权限。Go API 在后台处理 MinIO 对象清理，失败后自动重试。

## 对话 Worker 并发

每个对话 Worker 默认最多同时处理 10 个交互式会话轮次。可在 `deploy/docker/.env` 中设置 `CONVERSATION_WORKER_CONCURRENCY=10`，将值改为所需的正整数。已部署支持此配置的版本后，在该目录执行 `docker compose up -d --no-deps --no-build conversation-worker`，由新启动的 Worker 读取设置。PostgreSQL 和 RabbitMQ 两种调度模式都使用这个设置。

Web 聊天的推荐追问默认关闭。升级 Go API、Runtime、Web 和对话 Worker 后，在「内置能力」中启用。关闭时停止领取新任务，已经发布的问题仍可点击。接管前沿用 `CHAT_FOLLOW_UP_QUESTIONS_ENABLED`。

## RabbitMQ 和定时任务

默认使用 PostgreSQL 对话队列。要验证 RabbitMQ 模式，在部署环境设置 `RABBITMQ_USER`、`RABBITMQ_PASSWORD` 和 `RABBITMQ_URL`，由应用进程连接内部 `queue` 网络上的 broker。这三个值须指向同一个账号，URL 中的凭据需编码。RabbitMQ 使用 `rabbitmq-data` 数据卷和独立的 `personal-agent` vhost。

迁移并重建 Go API、Worker 和 Publisher。先排空正在生成的交互轮次，再切换 `CONVERSATION_DISPATCH_MODE=rabbitmq`。交互链路通过验证后，在「定时任务监控」启用定时任务。接管前可用 `SCHEDULED_TASKS_ENABLED` 配置初始值。启动时使用 `docker compose --profile rabbitmq up -d --build`，也可以在环境中设置 `COMPOSE_PROFILES=rabbitmq`。现有 PostgreSQL 上尚未领取的交互轮次由恢复扫描补建 Outbox。消费者验证轮次类型和数据库状态，重复唤醒只会取得一份业务执行权。

回滚可先关闭定时功能并停止 Publisher，等待运行中的 Worker 收尾，然后由包含 0210 迁移适配的兼容 Worker 以 `postgres` 模式领取交互轮次。保留数据库与 RabbitMQ 卷。恢复 RabbitMQ 后重新启用对应角色和定时功能，由业务状态及截止时间收敛待处理记录。

### 定时任务邮件通知

先执行 `0440_scheduled_task_email.sql` 迁移，再部署包含邮件支持的 API、会话 Worker 和 Web。已有任务的成功和失败通知都默认为关闭。保持 RabbitMQ 调度和定时任务开启，API 配置邮件验证码密钥及 SMTP 凭据存储。接管后，任务邮件可独立于账号自助服务开启。在管理后台的发件邮箱设置中配置并测试 SMTP，确保所有 API 副本都可访问 SMTP 主机和端口、读取对应凭证。邮件链接使用 API 的 `PUBLIC_USER_ORIGIN`。

在「定时任务监控」启用邮件通知，再用受控已验证邮箱验收一次成功和一次失败通知。接管前沿用 `SCHEDULED_TASK_EMAIL_ENABLED`。管理后台的「定时任务监控」显示待发送、失败、跳过、结果未知和最早积压时间。邮件服务器接收后，站内状态显示「邮件服务器已接收」。

关闭后停止登记、领取及授权新邮件。已经授权的 SMTP 提交会尝试写回结果。保留数据库记录及任务设置。再次启用时，发送窗口及授权版本仍有效的记录可以继续处理。

### 聊天文件导出

迁移数据库并部署 API、会话 Worker、Runtime 和 `document-renderer` 后，在「内置能力」启用聊天文件导出。接管前沿用 `DOCUMENT_EXPORTS_ENABLED`。文件预览使用同一个渲染器，Compose 默认启动它。渲染服务以非 root 身份运行，通过共享卷内的 Unix socket 接收 Word 和 PDF 渲染请求，使用镜像内的简体中文 A4 模板。Markdown 和 Excel 在会话 Worker 中生成。回滚时先关闭新导出入口，让在途轮次结束。已生成的文件可继续从聊天卡片下载。

排版镜像使用 Debian Bookworm 的 Pandoc 与 Writer。Pandoc 接收 Go 从已校验 Markdown 节点生成的静态 HTML。Bookworm 的 Pandoc 沙箱无法读取 DOCX writer 所需的包数据，因此文件与网络隔离由独立容器、只读根文件系统、固定转换参数及无网络运行提供。

### 表格模板转换（`table-worker`）

迁移数据库（`0340_table_transforms.sql`）并部署 API、会话 Worker、Runtime 和 `table-worker` 后，在「内置能力」启用表格模板转换。启动 Compose 时加上 `--profile table-transform`（或在环境变量中将 `table-transform` 加入 `COMPOSE_PROFILES`）。接管前沿用 `TABLE_TRANSFORM_ENABLED`。

`table-worker` 与 `document-renderer` 保持同等安全边界：非 root（UID 10001）、`network_mode: none`、只读根文件系统、`cap_drop: [ALL]`、独立的磁盘暂存卷和共享卷 Unix Socket（`/run/table-worker/worker.sock`）。镜像内置 Python 表格处理栈（`python-calamine`、`openpyxl`、`pandas`、`pandera`）及 `libreoffice-calc`，用于无头公式重算与零错误校验。移除服务前先关闭表格模板转换，等待在途轮次结束，已生成的成品表继续走现有下载接口。

每个会话轮次最多关联 24 个附件，单文件最大 50 MiB。沙箱用 `table-worker-scratch` 暂存上传、试算和成品，每个满载任务最多约需 2.4 GiB 的上传及输入副本空间，另需预留 Calc 和输出空间。线上应按并发数预留磁盘容量。超过 10 MiB 或超过 5,000 个可索引行的表格不写入逐行问答段落。


## 后端超时

在与本文件同目录的部署 `.env` 中按需写入秒数。Compose 将这些键传给 API、对话 Worker、Runtime、表格 Worker、渲染器与网关。默认值由 [defaults.env](../../backend-go/internal/timeouts/defaults.env) 提供。Compose 命令的环境变量优先于项目 `.env`，显式空值会在服务启动时被拒绝。值须为 1 至 2147483 的十进制整数。

| 旧键 | Go 生产栈迁移 |
| --- | --- |
| `LLM_RUNTIME_TIMEOUT_MS` | 删除。单次模型调用用 `LLM_CALL_TIMEOUT_SECONDS`，Go 的等待余量用 `SERVICE_TIMEOUT_GRACE_SECONDS`。 |
| `RUNTIME_UPSTREAM_TIMEOUT_MS` | 删除。主流程用 `LLM_CALL_TIMEOUT_SECONDS`，辅助模型用 `AUX_LLM_CALL_TIMEOUT_SECONDS`。 |
| `TABLE_TRANSFORM_ALLOWANCE_SECONDS` | 删除。表格草案和确认分别使用所在轮次的 `TURN_TIMEOUT_SECONDS`。 |
| `TABLE_WORKER_TIMEOUT_SECONDS` | 删除。用 `TABLE_WORKER_JOB_TIMEOUT_SECONDS` 配置每次探查、试算或执行。 |

旧键在此部署栈中已无效。以毫秒设置过的值在迁移时换算为秒。仓库中的旧版 TypeScript API 有独立的配置入口。

先用 `docker compose --profile table-transform config --quiet` 验证部署，将现有轮次排空后按启用的 profile 重建六个相关服务。回滚时恢复上一版本的服务镜像、Compose 和对应的 `.env`，再用相同的 profiles 重建。数据库 schema 无需迁移。

### MCP 连接

给 Go API 和对话 Worker 配置同一份 `MCP_CREDENTIAL_KEY`。使用 `openssl rand -base64 32` 生成密钥，并保留安全备份。密钥用于保护连接凭证和等待用户确认的参数。配置后，Web 用户可在账号菜单的「MCP 连接」添加公网 HTTPS 服务。站点所有者可在「MCP 模板」发布 GitHub 只读模板。发布前用最小权限 PAT 验证工具目录和实际查询。
