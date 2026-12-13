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

## 模型计量试运行

保持 `BILLING_METERING_MODE=off` 可只使用钱包。试算时设为 `shadow`，用量与交付照常核对，钱包余额保持原值。实扣试点使用 `live`，并在 `BILLING_METERING_ACCOUNTS` 显式列出允许收费的账号 ID。网关、Go API、会话 Worker 和 Runtime 必须成套部署。Go 与 Runtime 使用同一个独立的 `BILLING_METERING_TOKEN`，与已有 Runtime 和模型配置凭据分别生成。

本阶段可在受控试点通过现有模型配置草稿接口提交 `billingPrice`，随模型版本发布。它包含与 `BILLING_CURRENCY` 一致的 `currency`、每百万 token 的四项十进制字符串 `input`、`cacheRead`、`cacheWrite`、`output` 以及 `usageFormat`，取值为 `uncached`、`cache-read` 或 `cache-read-write`。只为已验证实际终帧和输出上限的路由配置售价。

保留 Runtime 的 `runtime-billing` 持久卷。Compose 示例运行单个 Runtime。多副本部署时每个副本用独立卷，缩容前确认待投递用量已入库。暂停新计费时保留凭据和卷，已有预留仍可继续结算。 [计费实现方案](../../docs/token-billing-implementation.md)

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

## RabbitMQ 和定时任务

默认使用 PostgreSQL 对话队列。要验证 RabbitMQ 模式，在部署环境设置 `RABBITMQ_USER`、`RABBITMQ_PASSWORD` 和 `RABBITMQ_URL`，由应用进程连接内部 `queue` 网络上的 broker。这三个值须指向同一个账号，URL 中的凭据需编码。RabbitMQ 使用 `rabbitmq-data` 数据卷和独立的 `personal-agent` vhost。

迁移并重建 Go API、Worker 和 Publisher。先排空正在生成的交互轮次，再切换 `CONVERSATION_DISPATCH_MODE=rabbitmq`。交互链路通过验证后，设置 `SCHEDULED_TASKS_ENABLED=true` 并重建 API、Worker。启动时使用 `docker compose --profile rabbitmq up -d --build`，也可以在环境中设置 `COMPOSE_PROFILES=rabbitmq`。现有 PostgreSQL 上尚未领取的交互轮次由恢复扫描补建 Outbox。消费者验证轮次类型和数据库状态，重复唤醒只会取得一份业务执行权。

回滚可先关闭定时功能并停止 Publisher，等待运行中的 Worker 收尾，然后由包含 0210 迁移适配的兼容 Worker 以 `postgres` 模式领取交互轮次。保留数据库与 RabbitMQ 卷。恢复 RabbitMQ 后重新启用对应角色和定时功能，由业务状态及截止时间收敛待处理记录。

### 聊天文件导出

迁移数据库并部署 API、会话 Worker、Runtime 和 `document-renderer` 后，通过 `DOCUMENT_EXPORTS_ENABLED=true` 启用 Web 聊天文件导出，启动 Compose 时加上 `--profile document-exports`。渲染服务以非 root 身份运行，通过共享卷内的 Unix socket 接收 Word 和 PDF 渲染请求，使用镜像内的简体中文 A4 模板。Markdown 和 Excel 在会话 Worker 中生成。回滚时先关闭新导出入口，让在途轮次结束后再移除渲染服务。已生成的文件继续使用现有下载接口。

排版镜像使用 Debian Bookworm 的 Pandoc 与 Writer。Pandoc 接收 Go 从已校验 Markdown 节点生成的静态 HTML。Bookworm 的 Pandoc 沙箱无法读取 DOCX writer 所需的包数据，因此文件与网络隔离由独立容器、只读根文件系统、固定转换参数及无网络运行提供。

### 表格模板转换（`table-worker`）

迁移数据库（`0340_table_transforms.sql`）并部署 API、会话 Worker、Runtime 和 `table-worker` 后，通过 `TABLE_TRANSFORM_ENABLED=true` 启用「表格模板转换」内置技能，启动 Compose 时加上 `--profile table-transform`（或在环境变量中将 `table-transform` 加入 `COMPOSE_PROFILES`）。

`table-worker` 与 `document-renderer` 保持同等安全边界：非 root（UID 10001）、`network_mode: none`、只读根文件系统、`cap_drop: [ALL]`、独立的磁盘暂存卷和共享卷 Unix Socket（`/run/table-worker/worker.sock`）。镜像内置 Python 表格处理栈（`python-calamine`、`openpyxl`、`pandas`、`pandera`）及 `libreoffice-calc`，用于无头公式重算与零错误校验。回滚时关闭 `TABLE_TRANSFORM_ENABLED=false`，待在途轮次结束后移除 `table-worker` 服务，已生成的成品表继续走现有下载接口。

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

先用 `docker compose --profile table-transform --profile document-exports config --quiet` 验证部署，将现有轮次排空后按启用的 profile 重建六个相关服务。回滚时恢复上一版本的服务镜像、Compose 和对应的 `.env`，再用相同的 profiles 重建。数据库 schema 无需迁移。
