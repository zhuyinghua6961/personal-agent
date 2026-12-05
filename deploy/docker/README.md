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
- 浏览器通过同源 Go API 上传、预览和下载。头像支持 JPEG、PNG、GIF、WebP，最大 5 MiB，单个附件最大 20 MiB。附件可存储和浏览，模型侧附件读取留待后续接入。
- 删除附件或替换头像后，旧对象立即失去 API 访问权限。Go API 在后台处理 MinIO 对象清理，失败后自动重试。
