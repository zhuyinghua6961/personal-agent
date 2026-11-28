# 站内公告

后端通过共享路由加载公告模块。先按 [后端启动说明](../../../README.md) 安装依赖、配置数据库并运行 `npm run db:migrate`，再启动后端。管理台使用共享 OIDC 登录，在侧栏打开「站内公告」。本地 JWKS 可签发 API 验证所需的用户和管理员令牌，浏览器登录使用配置了授权码流程的 OIDC 服务。

## 接口约定

- 管理列表按创建时间倒序。`status` 可筛选记录状态 `draft`、`published`、`withdrawn`，也可筛选展示状态 `scheduled`、`live`、`expired`。返回的 `status` 是记录状态，`displayStatus` 是当前展示状态。
- 管理页直接预览当前编辑内容。已发布公告的正文保留，发布和撤回沿用修订冲突及事务内审计约定。
- 用户列表按 `startsAt` 倒序，并返回当前账号的 `readAt`。两个列表均支持 `limit` 和 `cursor`，默认每页 20 条，最多 100 条。客户端把返回的 `nextCursor` 原样传入下一页。
- `PUT /v1/announcements/{id}/read` 在公告可见时记录首次确认时间。重复确认返回原时间，公告不可见时返回 `404 ANNOUNCEMENT_NOT_FOUND`。到期和撤回保留已读记录。
- 生效和到期时间以 ISO 8601 UTC 传输，精度为毫秒。省略 `startsAt` 时用服务端当前时间。结束时间为空时持续生效。

## 本地验证

在 `backend/` 执行以下命令。测试使用实际 PostgreSQL、临时 schema、本地 JWKS、独立设备令牌和可控时钟。可用 `TEST_DATABASE_URL` 指定测试数据库。

```sh
node --env-file-if-exists=.env --import tsx --test test/announcements.test.ts
```
