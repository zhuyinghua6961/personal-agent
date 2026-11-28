# Keycloak 邮箱自助

此页记录历史 Keycloak 实现，供旧环境和回滚使用。当前 Go 应用采用自身登录入口，已有账号按 [Go 账号迁移步骤](../../backend-go/README.md#账号迁移与回滚) 处理。

本项目使用 Keycloak 浏览器认证 SPI。在原有用户名及邮箱密码认证之外，登录表单也接受邮箱验证码。成功后由 Keycloak 完成后续 MFA、会话建立和 OIDC 授权码签发，前端继续使用 PKCE S256 和现有管理员分流。Go 依旧依据数据库角色和停用状态授权。

## 本地联调

需要 Java 21、Maven、Keycloak 26.4.7 解压目录、Mailpit、Go、Node.js 24 和 PostgreSQL。以下命令在仓库根目录执行。准备一个专供本地测试的 Keycloak 解压目录，启动脚本会在其中安装 JAR。

```sh
sh backend-go/scripts/install-local.sh
mvn -B -f deploy/keycloak/pom.xml package
export LOCAL_KEYCLOAK_HOME=/absolute/path/to/keycloak-26.4.7
export LOCAL_MAILPIT_BIN=/absolute/path/to/mailpit
# 必要时设置 LOCAL_PG_BIN，指向 PostgreSQL 的 bin 目录。
node backend-go/scripts/stack.mjs start keycloak
npx playwright install chromium
node backend-go/scripts/verify-account-self-service.mjs
node backend-go/scripts/stack.mjs start go-test
node backend-go/scripts/verify-multi-provider.mjs
```

| 服务 | 地址 |
| --- | --- |
| 统一登录及用户端 | http://127.0.0.1:18481 |
| Vue 管理端 | http://127.0.0.1:18480 |
| Keycloak realm | http://127.0.0.1:17301/realms/personal-agent |
| Mailpit | http://127.0.0.1:18025 |
| SMTP | 127.0.0.1:11025 |

本地所有者为 `local-owner`，运营管理员为 `local-operator`，测试密码均为 `Local-owner-password-8395!`。手工验证时，在所有者的「发件邮箱」页添加 `127.0.0.1`、端口 `11025`、无加密和测试发件地址，用户名与密码留空。浏览器验证脚本会自动配置并发送测试邮件。脚本生成的账号和测试邮件只存在于本地。

可用 `LOCAL_BROWSER_EXECUTABLE` 指定本机 Chrome。使用 `node backend-go/scripts/stack.mjs stop keycloak` 停止该栈，测试数据保存在 `backend-go/.local/keycloak/`。

## 升级已有部署

1. 备份 Keycloak 和应用 PostgreSQL 数据库，保留 issuer、realm、OIDC 客户端、用户主体 `sub` 和密钥历史引用。停止旧邀请投递进程和外部邀请桥，等待进行中的发送结束。Compose 部署可用 `docker compose stop invitation-worker` 在更新配置前停止旧服务。
2. 运行 `docker compose run --rm --build db-migrate`，或对现有应用数据库运行新版本的 `bin/db migrate`。迁移 `0050_account_self_service.sql` 将待发送邀请标为 `cancelled`，清除其租约并追加审计。已发送及其他历史记录仍可按 ID 查询。使用 `docker compose up -d --build --remove-orphans` 移除旧 worker 容器。其他部署方式也应移除旧 worker 的启动项。
3. 用部署的 Keycloak 版本构建 SPI。仓库内置版本为 26.4.7，匹配其他版本时使用 `-Dkeycloak.version=<版本>` 重新编译并先在恢复副本验证。将 `deploy/keycloak/target/personal-agent-keycloak-1.0.0.jar` 安装到每个 Keycloak 节点的 `providers/`，按现有发布流程运行 `kc.sh build` 并滚动重启。容器部署在构建 Keycloak 镜像时复制 JAR。
4. 复制现有 Browser Flow。进入复制流程的 Forms 子流程，替换 Username Password Form 为 **Personal Agent Password or Email Code**，设为 **Required**，放在所有依赖用户的 MFA 或条件步骤之前。保留 Cookie、SSO 和现有 MFA 步骤。将复制后的流程配置为用户客户端的 Browser Flow。管理端继续经用户端分流，管理客户端保留其已有 MFA 及登录策略。若两客户端共用流程，将其同时配置到两个客户端。应用独占 realm 可绑定为 realm 的 Browser 流程。
5. 在 realm 启用 email 登录、关闭重复邮箱、关闭 Keycloak 内建公开注册和忘记密码。保留旧用户名和密码策略，注册与自助修改还要求密码长度为 12–128 个字符。确保用户 Profile 允许只凭用户名和邮箱创建账号，注册表单只采集这两项身份信息。已验证邮箱沿用 Keycloak 的 `emailVerified` 标记，现有未验证账号应先经正常的邮箱验证。排查已有重复邮箱后再启用邮箱登录。若要求用户所有自助密码操作统一走验证码，停用应用用户对原生 Keycloak 自助改密入口的访问。
6. 新建只开 Service Accounts 的机密 OIDC 客户端，例如 `personal-agent-accounts`。关闭标准流和直接授权流，在 `realm-management` 授予 `query-users` 和 `manage-users`，或赋予等效的用户查询、创建、重置密码及注销权限。保留现有前端客户端的回调、Web Origins、独立 API audience 与 S256 要求。Go 的管理客户端声明设置为 `OIDC_ADMIN_CLIENT_CLAIM=azp`，已有自定义声明可沿用。
7. 在 Go 部署环境设置 `ACCOUNT_SELF_SERVICE=true`、`ACCOUNT_KEYCLOAK_CLIENT_ID`、`ACCOUNT_KEYCLOAK_CLIENT_SECRET`、`ACCOUNT_KEYCLOAK_BRIDGE_TOKEN` 和 `ACCOUNT_CODE_HMAC_KEY`。HMAC 密钥使用 `openssl rand -base64 32` 生成，在所有 Go 实例间保持一致。默认通过 `OIDC_ISSUER` 调用 Keycloak 管理 API，可用 `ACCOUNT_KEYCLOAK_URL` 设置单独的私网 HTTPS realm 地址。启用后重建 Go 和两个前端镜像，独立构建前端时传入 `VITE_ACCOUNT_SELF_SERVICE=true`。
8. 在 Keycloak 节点设置 `PERSONAL_AGENT_USER_ORIGIN=https://<用户域名>`、`PERSONAL_AGENT_ACCOUNT_API=https://<私网 API 地址>` 和 `PERSONAL_AGENT_ACCOUNT_BRIDGE_TOKEN`。桥接令牌与 Go 的 `ACCOUNT_KEYCLOAK_BRIDGE_TOKEN` 一致。通过私网 TLS 转发 `/internal/v1/account/login/`，Compose 同网络可使用 `https://gateway:8443` 并将内部 CA 加入 Keycloak 信任库。外部 Keycloak 应通过私网入口访问。公开用户域名和管理域名继续拒绝 `/internal/` 请求。
9. 通过所有者的「发件邮箱」保存 SMTP 参数并发送测试邮件。生产密钥适配器须支持 Go 的 `write`、`exists` 和 `resolve` 协议。SMTP 使用单独的 `providerId=account.smtp` 命名空间，`origin` 是包含加密方式、主机、端口和 SMTP 用户名的绑定值。读操作接收 `{operation,providerId,origin,reference}`，通过标准输出返回 `{"apiKey":"…"}`。读写两端验证绑定值，只允许 Go API 读取 SMTP 密钥。部署环境提供所有服务器专用参数和凭证。

登录和重置邮件使用相同的受理提示，以免向调用者暴露邮箱状态。验证码在 5 分钟内使用，单用途、单次有效。同一用途和邮箱两次发送最少间隔 60 秒，连错 5 次须重新发送。注册和登录后的修改密码会报告实际发送失败，登录和找回密码经后台异步发送，可通过试发邮件和后台不含凭证的失败日志排查。

改密后 Go 触发 Keycloak 用户注销并拒绝旧 access token。远端注销暂时失败时，Go 暂停该主体的既有 API 会话并后台重试。Keycloak 节点与 PostgreSQL 使用同步的系统时钟。回退认证表单时保留 Go 的会话撤销检查，并继续使用新增数据库迁移。
