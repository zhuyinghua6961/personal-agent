# Personal Agent Go 后端

Go API 管理应用账号、登录与权限。PostgreSQL 保存账号、密码凭证和对话归属，Redis 保存设备会话、数字验证码和短时登录限流计数。TypeScript Runtime 继续负责供应商访问和生成。

## 本地启动

需要 Go 1.24.3+、Node.js 24、PostgreSQL 14+、Redis 和 OpenSSL。若 `pg_config --bindir` 缺少服务端二进制文件，可设置 `LOCAL_PG_BIN`。在工作区根目录运行。

```sh
npm run local:install
npm run local:start
npm run local:status
npm run local:stop
```

| 服务 | 地址 |
| --- | --- |
| Vue 管理端 | https://127.0.0.1:16481/admin/ |
| 应用登录及用户端 | https://127.0.0.1:16481 |
| Go API | http://127.0.0.1:14300/healthz |
| TS Runtime | http://127.0.0.1:14301 |
| 模拟供应商 | http://127.0.0.1:15310 |
| PostgreSQL | 127.0.0.1:56732 |
| Redis | 127.0.0.1:56733 |

本地登录用户名为 `owner`、`operator`、`user`，初始密码均为 `Personal-agent-local-42!`。页面显示六位登录数字验证码，刷新会使上一题失效。验证码 2 分钟内有效，最多 3 次错误。邮箱验证码分别用于注册、忘记密码和改密。浏览器使用本地自签证书。数据与运行日志位于 `backend-go/.local/go/`。

### 本地资料与附件

安装 MinIO 与 `mc` 后，通过 `LOCAL_MINIO_BIN`、`LOCAL_MC_BIN` 传入二进制绝对路径。也可用以下命令编译与 Docker 部署相同的版本。

```sh
mkdir -p "$PWD/backend-go/.local/bin"
GOBIN="$PWD/backend-go/.local/bin" go install github.com/minio/minio@RELEASE.2025-10-15T17-29-55Z
GOBIN="$PWD/backend-go/.local/bin" go install github.com/minio/mc@RELEASE.2025-08-13T08-35-41Z
export LOCAL_MINIO_BIN="$PWD/backend-go/.local/bin/minio"
export LOCAL_MC_BIN="$PWD/backend-go/.local/bin/mc"
npm run local:start
```

已启动的本地实例需先运行 `npm run local:stop`。启动脚本会绑定到环回地址，初始化私有桶，并在当前实例目录中持久保存对象和本地凭证。已有私有存储时可通过 [环境变量样例](.env.example) 配置 `OBJECT_STORAGE_*`，由启动脚本传给 Go API。

使用 Mailpit 和 Chromium 可以重复运行资料与附件验收。在工作区根目录执行，浏览器入口为 [https://127.0.0.1:14481](https://127.0.0.1:14481)。

```sh
# Mailpit 需位于 PATH 中，也可设置 LOCAL_MAILPIT_BIN 为绝对路径。
npx playwright install chromium
node backend-go/scripts/stack.mjs start auth-test
node backend-go/scripts/verify-workspace-storage.mjs
```

验收使用默认会话时长。也可设置 `LOCAL_BROWSER_EXECUTABLE` 使用已安装的 Chromium 或 Chrome。

### 文档解析与来源定位

Go API 在附件上传完成后异步解析有文本层的 PDF、UTF-8 TXT 和 Markdown。已有附件可从文件栏发起解析。非 Docker 环境需要在 API 的 `PATH` 中安装 Poppler 的 `pdfinfo` 和 `pdftotext`（macOS 为 `brew install poppler`）。PDF 保留原始页码，扫描件、加密文件和损坏文件显示各自的失败原因。解析限制为 60 秒、2,000 页、8 MiB 提取文本和 20,000 个文本段。Markdown 预览保留源码。

接口沿用现有账号、对话和附件权限，归档对话也可读取。以下路径均相对于 `/v1/conversations/{conversationId}/files/{attachmentId}`。

| 请求 | 用途 |
| --- | --- |
| `GET /document` | 返回 `kind` 与 `status`。解析完成时返回 `segmentCount` 和 PDF 的 `pageCount`。失败时返回 `errorCode` 和 `errorMessage`。 |
| `POST /document` | 为历史附件排队，或重试失败任务。返回最新文档状态，已解析返回 200，其余返回 202。 |
| `GET /document/segments?after=0&limit=20` | 按 `ordinal` 返回 `segments` 和 `nextAfter`。将非空的 `nextAfter` 用作下次的 `after`。`limit` 范围为 1–100。PDF 可用 `page` 筛选，空白页返回空数组。 |
| `GET /document/segments/{sourceId}` | 返回 `{segment}`。每段含 `sourceId`、`ordinal`、`text`，以及 PDF 的 `page` 或文本的 `lineStart`、`lineEnd`。页码、段序和行号都从 1 开始。 |

附件列表和上传响应也会返回可解析附件的 `document`。状态为 `unparsed`、`queued`、`parsing`、`ready` 或 `failed`。段落接口在解析完成前返回 409。来源标识仅在附件内唯一，问答集成应保存 `attachmentId` 和 `sourceId`，并使用所属对话 ID 拼接接口或预览链接 `/?conversation={id}&attachment={attachmentId}&source={sourceId}`。

使用已配置 MinIO 和 Poppler 的 `auth-test` 环境运行 `node backend-go/scripts/verify-attachment-documents.mjs`。

### 对话历史验收

在上面的 `auth-test` 环境启动后，从仓库根目录运行。脚本使用 MinIO 验证归档期间附件仍可访问。

```sh
node backend-go/scripts/verify-conversation-history.mjs
VITE_ACCOUNT_SELF_SERVICE=true npm run build --prefix frontend/user
(cd backend-go && TEST_DATABASE_URL=postgresql://personal_agent@127.0.0.1:60732/postgres go test -race -count=1 ./...)
```

`POST /v1/conversations` 接收首条消息的 `content` 和 `modelId`，要求 `Idempotency-Key`，成功时返回 HTTP 202、对话 ID 和首轮消息 ID。变更标题、置顶或归档时使用 `PATCH /v1/conversations/{id}`。迁移 `0080_conversation_history.sql` 由现有迁移器应用，已有对话默认未置顶、未归档。

## 独立进程

在 `backend-go/` 下构建并使用 [环境变量样例](.env.example) 配置服务。空库首次引导设定 `BOOTSTRAP_OWNER_SUB`，值是固定的账号 ID。密码由 `set-password` 在终端中读取。

```sh
go build -o bin/ ./cmd/...
bin/db migrate
bin/db bootstrap-owner
bin/db set-password "$BOOTSTRAP_OWNER_SUB" "$OWNER_USERNAME"
bin/api
# 在另一终端启动对话 worker
bin/conversation-worker
```

API 用 `RUNTIME_SERVICE_TOKEN` 调用 Runtime，Runtime 用独立的 `MODEL_CONFIG_READ_TOKEN` 读取后端版本。使用版本化模型配置时，Runtime 需要 `MODEL_CONFIG_BACKEND_URL` 和与后端对应的凭证解析器，且应保留已有版本的凭证引用。开发目录中的文件格式与 TS 后端和 Runtime 一致。

生产设置 `NODE_ENV=production`，使用 HTTPS 服务地址，并通过 `MODEL_CONFIG_SECRET_COMMAND` 配置凭证写入与探测。命令使用绝对路径，通过 stdin 接收单个 JSON 对象，在 stdout 返回单个 JSON 对象。写入请求字段为 `operation: "write"`、`providerId`、`origin`、`apiKey`，返回 `{"reference":"…"}`。探测请求字段为 `operation: "exists"`、`providerId`、`origin`、`reference`，返回 `{"exists":true}` 或 `{"exists":false}`。每次写入创建新引用。复用原 TS 写入模块时，将命令设为可执行的 `scripts/ts-credential-bridge.mjs`，并设置绝对路径 `MODEL_CONFIG_SECRET_MODULE`。Runtime 的解析器模块仍由 Runtime 单独配置。

SMTP 授权码用于发送邮件，也支持将同一 SMTP 主机与用户名的授权码重新绑定到修改后的传输配置。生产写入器还需处理 `operation: "resolve"`，使用相同绑定和引用读回 `{"apiKey":"…"}`。部署变量和同源规则见 [Docker 部署说明](../deploy/docker/README.md)。

## 验证

在工作区根目录执行。浏览器和 SMTP 回归需要 Playwright Chromium 与 Mailpit，已有可执行文件时可通过 `LOCAL_BROWSER_EXECUTABLE` 和 `LOCAL_MAILPIT_BIN` 指定。

```sh
npx playwright install chromium
npm run local:verify
```

回归用 `auth-test` 独立数据库、Redis 和 Mailpit，涵盖同源登录、角色跳转、会话和验证码、SMTP 授权码与邮箱流程，以及两家模拟供应商的保存、发现、发布、回滚和密钥绑定。数据库测试覆盖迁移重跑、权限、审计事务和对话任务恢复。历史 OIDC 验收脚本对应原实现，可在其历史版本中使用。

## 账号迁移与回滚

1. 备份应用 PostgreSQL、同一时间点的 Keycloak 库、当前网关和 API/worker 镜像，以及版本化模型和 SMTP 密钥适配器与引用。在隔离环境恢复两个数据库。禁止迁移期间切换源 realm 或重建账号 ID。
2. 用恢复副本配置 `DATABASE_URL`、`KEYCLOAK_COPY_DATABASE_URL` 和 `KEYCLOAK_COPY_REALM`。源库连接使用最小权限只读账号。对目标副本执行 `db migrate`，然后执行 `db import-keycloak`。预演报告只输出账号 ID、角色、处理结果和可登录所有者数，事务会回滚。核对首位所有者的原 ID、角色、邮箱，以及账号与对话的外键关系。
3. 处理报告中的 `conflict`、`unmatched_or_needs_manual_review` 和 `manual_recovery_required`。按账号原 ID 核验身份。必要时使用 `db set-password ACCOUNT_ID USERNAME` 为原账号设置密码。现有应用邮箱保持原值，仅当与 Keycloak 已验证邮箱匹配时启用邮件恢复。密码凭证只接受受控参数的 Keycloak Argon2id 和 PBKDF2-SHA256/SHA512 格式，识别状态为 `password_compatible`。无法兼容且有已验证邮箱的账号走 `email_reset_required`，在用户站点使用「忘记密码」。待完成 Keycloak 必要操作和联邦账号也走恢复流程。
4. 在副本执行 `db import-keycloak --apply`。验证首位所有者使用原密码进入管理端，确认普通用户读取原对话，抽测一位需重置账号的邮件和新密码登录。对配置了密码的所有者执行真实登录，报告中的凭证数量用于筛查，实际登录才是放行条件。可兼容旧凭证在成功验证后按需升级。重复导入保留已配置登录的账号。
5. 正式切换时先暂停写入与旧 worker，重新取得一致的备份并按演练步骤迁移。先启动 PostgreSQL、Redis、Go API、Runtime 和网关，再启动新 worker。网关和两个前端须同时切到新登录入口。确认角色跳转、SMTP、模型版本读取、对话 SSE 和双设备退出后开放写入。现有对话和模型版本的所有权以原账号 ID 为准。
6. 开放写入前需要回滚时，停用新网关、API 和 worker，恢复原网关、OIDC 配置和对应镜像组。保留 PostgreSQL 新增列；如需恢复快照，仅使用已确认没有新写入的切换点。旧会话需重新登录。正式开放写入后，先冻结写入、额外备份并核对新增账号、改密、停用及对话；这些变更不会自动同步到旧 Keycloak。按原 ID 完成受影响账号的凭证与状态重置或其它必要对账后，再恢复旧登录。Redis 会话在回退时作废，若再次切到 Go，使用全新的 Redis 会话库或会话卷。服务器专用配置和凭证沿用目标环境的备份和密钥管理方式。
