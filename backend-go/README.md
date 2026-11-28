# Personal Agent Go 后端

Go 后端提供独立的 HTTP API、会话 worker 和数据库命令。HTTP 使用 chi，PostgreSQL 使用 pgx。TS Runtime 继续处理模型供应商访问、密钥解析和生成。

邮箱注册、三种登录和密码自助使用 [Keycloak 与 Mailpit 本地栈](../deploy/keycloak/README.md#本地联调)。该文档也包含现有数据库和 Keycloak 的升级步骤。

## 本地启动

在工作区根目录运行。需要 Go 1.24.3 或更新版本、Node.js 24、npm 和 PostgreSQL 14 或更新版本。若 `pg_config --bindir` 指向的目录缺少服务端二进制文件，设置 `LOCAL_PG_BIN` 为含 `initdb` 和 `pg_ctl` 的目录。

```sh
sh backend-go/scripts/install-local.sh
node backend-go/scripts/stack.mjs start
node backend-go/scripts/stack.mjs status
node backend-go/scripts/stack.mjs stop
```

| 服务 | 地址 |
| --- | --- |
| Go API | http://127.0.0.1:14300 |
| Vue 管理端 | http://127.0.0.1:16480 |
| 统一登录 / 用户端 | http://127.0.0.1:16481 |
| TS Runtime | http://127.0.0.1:14301 |
| OIDC 开发替身 | http://127.0.0.1:15301 |
| 模拟供应商 | http://127.0.0.1:15310 |
| PostgreSQL | 127.0.0.1:56732 |

统一登录接受 `owner@example.test`、`operator@example.test` 和 `user@example.test`，本地密码为 `LocalAgent-2026!`，可用 `LOCAL_LOGIN_PASSWORD` 覆盖。输入页面显示的四位数字验证码。后端根据数据库角色决定去向。用户端可在两个独立浏览器上下文用普通用户登录，验证跨设备会话同步。栈日志、密钥目录、Vite 缓存和 PostgreSQL 数据位于 `backend-go/.local/go/`，停止后保留。安装脚本优先使用现有依赖，缺失时在 `backend-go/.local/deps/` 暂存并安装相应工作区。

## 独立进程

在 `backend-go/` 运行。为每个进程设置 [配置样例](.env.example) 中适用的环境变量。开发栈自动生成配置和服务令牌。

```sh
go build -o bin/ ./cmd/...
bin/db migrate
bin/db bootstrap-owner
bin/api
bin/conversation-worker
```

分别启动 API 和对话 worker。首次初始化空库时运行 `bootstrap-owner`，并设置 `BOOTSTRAP_OWNER_SUB`。各进程接收 `SIGINT` 和 `SIGTERM`。

API 用 `RUNTIME_SERVICE_TOKEN` 调用 Runtime，Runtime 用独立的 `MODEL_CONFIG_READ_TOKEN` 读取后端版本。使用版本化模型配置时，Runtime 需要 `MODEL_CONFIG_BACKEND_URL` 和与后端对应的凭证解析器，且应保留已有版本的凭证引用。开发目录中的文件格式与 TS 后端和 Runtime 一致。

生产设置 `NODE_ENV=production`，使用 HTTPS 服务地址，并通过 `MODEL_CONFIG_SECRET_COMMAND` 配置凭证写入与探测。命令使用绝对路径，通过 stdin 接收单个 JSON 对象，在 stdout 返回单个 JSON 对象。写入请求字段为 `operation: "write"`、`providerId`、`origin`、`apiKey`，返回 `{"reference":"…"}`。探测请求字段为 `operation: "exists"`、`providerId`、`origin`、`reference`，返回 `{"exists":true}` 或 `{"exists":false}`。每次写入创建新引用。复用原 TS 写入模块时，将命令设为可执行的 `scripts/ts-credential-bridge.mjs`，并设置绝对路径 `MODEL_CONFIG_SECRET_MODULE`。Runtime 的解析器模块仍由 Runtime 单独配置。

## 验证

```sh
sh backend-go/scripts/verify-local.sh
```

脚本使用不同的端口和 PostgreSQL 实例运行 `go-test` 与 `ts-test`。两套实现都经过相同的 HTTP 和 SSE 用例，并通过各自前端的 Vite 代理访问。验证包含 audience 与服务令牌隔离、停用后的旧令牌、最后一位 owner、历史邀请读取、模型发布回滚、公告跨设备已读、两设备实时对话、断线续传和并发幂等提交。

兼容性用例将 TS 测试库备份恢复到一个临时数据库，验证 Go 迁移对它报告零待应用项、Go API 可读取已有记录和 TS 分页游标，并反向验证 TS 迁移工具识别 Go 数据库的迁移记录。Go 测试使用独立临时 schema 验证空库迁移、审计失败回滚、并发 owner 变更、任务领取和租约恢复，以及切换生效版本后生成仍使用入队版本。直接运行 `go test ./...` 时，可用 `TEST_DATABASE_URL` 启用数据库用例。

已安装工作区 Playwright 和 Chromium 时，可在 Go 开发栈启动后运行 `node backend-go/scripts/browser-smoke.mjs`，通过真实页面验证管理端登录和双设备用户对话。也可通过 `LOCAL_BROWSER_EXECUTABLE` 指向本机 Chrome。

统一登录与模型目录的浏览器联调使用 `go-test`。在工作区根目录运行 `node backend-go/scripts/stack.mjs start go-test`，再运行 `node backend-go/scripts/verify-console.mjs`。脚本使用模拟供应商的分页、空目录、错误密钥和延迟响应。

## 兼容范围与差异

- 已实现 TS 后端的 `/v1`、`/v1/admin` 和 `GET /internal/v1/model-config/versions/{id}`。Runtime 的 `/internal/v1/models`、`/internal/v1/llm/stream` 以及模型地址校验和试跑路由继续由 Runtime 提供。
- 公告、账号、审计和模型版本的分页游标格式与 TS 一致。SSE 的事件名、载荷、提交顺序、保留窗口和断线游标与 TS 一致。JSON 属性顺序、JSONB 事件序列化空白和传输分块可能不同。
- Go 使用标准库解析 HTTP 和 RFC 3339 时间。异常 URL 转义、包含非法 UTF-16 的 JSON、以及 TS `Date.parse` 接受的宽松日期写法可能得到不同响应。客户端使用规范 JSON、时间戳和 API 原生游标可保持相同契约。
- 生产凭证适配器通过可执行命令调用。Go、TS 的对照验收使用本地 OIDC 替身和模拟模型供应商。邮箱自助验收使用真实 Keycloak。生产身份和密钥后端需要按部署配置验证。

## 切换与回滚

1. 固定将要部署的 TS 和 Go 版本。备份 PostgreSQL，保留当前模型密钥及其历史引用。在恢复副本上运行 Go `bin/db migrate`，并验证 Go API 能读取现有账号、版本和会话。
2. 为 Go API 和对话 worker 配置现有数据库 DSN、OIDC audiences 与客户端、Runtime 令牌、超时及凭证适配器。启动 Go API 到独立地址，用现有前端令牌演练鉴权、目录、公告和 SSE。
3. 停止旧 worker，确认进程退出。已在生成的任务在正常终止时以中断结束，异常退出遗留的任务由 Go worker 在租约过期后恢复，排队任务按原模型版本执行。邀请停发与迁移顺序见 [Keycloak 升级步骤](../deploy/keycloak/README.md#升级已有部署)。
4. 将公网 API 反代和 Runtime 的 `MODEL_CONFIG_BACKEND_URL` 指向 Go API，启动 Go 对话 worker。确认私网版本读取、双设备 SSE 续传和生成。
5. 启用邮箱自助之前，可停止 Go 对话 worker，将反代目标改回 TS API 并启动 TS 对话 worker。启用邮箱自助之后，按 Keycloak 文档回退认证表单，继续由 Go 处理会话撤销。
