# Personal Agent 本地联调

当前应用使用 Go API、Vue 管理端、React 用户端、PostgreSQL 和 Redis。TypeScript Runtime 继续调用 LLM 供应商。

```sh
npm run local:install
npm run local:start
npm run local:status
```

本地需要 Go 1.24.3+、Node.js 24、PostgreSQL 14+、Redis 和 OpenSSL。[用户端](https://127.0.0.1:16481/) 与 [管理端](https://127.0.0.1:16481/admin/) 使用同一 HTTPS 地址和本地自签证书。登录使用 `owner`、`operator` 或 `user`，密码为 `Personal-agent-local-42!`，验证码以页面显示为准。运行 `npm run local:stop` 可停止服务并保留本地数据。

本地浏览器、邮件和数据库回归步骤以及旧账号迁移见 [Go 后端说明](backend-go/README.md)。目标主机配置见 [Docker 部署说明](deploy/docker/README.md)。旧版 TypeScript API 和 Keycloak 联调用于历史版本和迁移演练。
